//! Node/Bun bindings for the native FASTA and FASTQ sorter.

use std::{
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, MutexGuard, PoisonError, Weak,
    },
    thread,
};

use genotype_engine::{
    fastq::FastqBatch as EngineBatch,
    sequence_sort::{
        AdjacentRecords, DedupBy, ExternalSequenceSorter, ExternalSortOptions,
        MemorySequenceSorter, RunCodecs, SeqRecordArena, SortBy, SortFormat, SortOutputBatch,
        SpillOptions,
    },
    EngineError,
};
use napi::{
    bindgen_prelude::{Either, Object},
    Env, Error, JsDeferred,
};
use napi_derive::napi;

use crate::fastq::FastqBatch;

const OUTPUT_RECORDS: u32 = 8192;

type Response = Either<(), Option<FastqBatch>>;
type Resolver = Box<dyn FnOnce(Env) -> napi::Result<Response> + Send>;
type Reply = JsDeferred<Response, Resolver>;
type EnvironmentWorkers = Rc<RefCell<Vec<Weak<SortWorker>>>>;

thread_local! {
    static WORKERS: RefCell<HashMap<usize, EnvironmentWorkers>> = RefCell::default();
}

enum InputCommand {
    Push(EngineBatch),
    Finish,
}

enum Mailbox {
    Input(Option<InputCommand>),
    Output(Option<u32>),
}

impl Default for Mailbox {
    fn default() -> Self {
        Self::Input(None)
    }
}

impl Mailbox {
    fn take_input(&mut self) -> Result<Option<InputCommand>, EngineError> {
        match self {
            Self::Input(pending) => Ok(pending.take()),
            Self::Output(_) => Err(invalid_transition()),
        }
    }

    fn take_read(&mut self) -> Result<Option<u32>, EngineError> {
        match self {
            Self::Output(pending) => Ok(pending.take()),
            Self::Input(_) => Err(invalid_transition()),
        }
    }

    fn clear(&mut self) {
        match self {
            Self::Input(pending) => *pending = None,
            Self::Output(pending) => *pending = None,
        }
    }
}

#[derive(Default)]
struct State {
    mailbox: Mailbox,
    // Kept in the slot until the command settles, even after the worker takes it.
    reply: Option<Reply>,
    close_replies: Vec<Reply>,
    input_storage: Option<EngineBatch>,
    // Resources are gone at release; environment cleanup also waits for NAPI replies.
    released: bool,
    stopped: bool,
    failure: Option<Arc<EngineError>>,
}

#[derive(Default)]
struct SortWorker {
    state: Mutex<State>,
    changed: Condvar,
    closing: AtomicBool,
}

impl SortWorker {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn wait<'a>(&self, state: MutexGuard<'a, State>) -> MutexGuard<'a, State> {
        self.changed
            .wait(state)
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn check_open(&self) -> Result<(), EngineError> {
        if self.closing.load(Ordering::Relaxed) {
            return Err(EngineError::InvalidArgument(
                "sequence sorter is closed".into(),
            ));
        }
        Ok(())
    }

    fn request_close(&self) {
        let _state = self.lock();
        self.closing.store(true, Ordering::Relaxed);
        self.changed.notify_all();
    }

    fn receive<T>(
        &self,
        take: impl Fn(&mut Mailbox) -> Result<Option<T>, EngineError>,
    ) -> Result<T, EngineError> {
        let mut state = self.lock();
        loop {
            self.check_open()?;
            if let Some(command) = take(&mut state.mailbox)? {
                return Ok(command);
            }
            state = self.wait(state);
        }
    }

    fn publish(&self, batch: Option<EngineBatch>) -> Result<(), EngineError> {
        let mut state = self.lock();
        self.check_open()?;
        let reply = state.reply.take().ok_or_else(invalid_transition)?;
        drop(state);
        if let Some(batch) = batch {
            resolve_read(reply, Some(batch));
        } else {
            resolve_ack(reply);
        }
        Ok(())
    }

    fn finish(&self, result: Result<Option<EngineBatch>, EngineError>) {
        let mut state = self.lock();
        let result = result
            .and_then(|batch| self.check_open().map(|()| batch))
            .map_err(Arc::new);
        if let Err(error) = &result {
            if !self.closing.load(Ordering::Relaxed) {
                state.failure = Some(Arc::clone(error));
            }
        }
        state.mailbox.clear();
        state.input_storage = None;
        let reply = state.reply.take();
        state.released = true;
        let closes = std::mem::take(&mut state.close_replies);
        drop(state);

        if let Some(reply) = reply {
            match result {
                Err(error) => reply.reject(engine_error_to_napi(&*error)),
                Ok(batch) => resolve_read(reply, batch),
            }
        }
        for close in closes {
            resolve_ack(close);
        }
        self.lock().stopped = true;
        self.changed.notify_all();
    }
}

fn invalid_transition() -> EngineError {
    EngineError::InvalidArgument("invalid sequence sort lifecycle transition".into())
}

fn engine_error_to_napi(error: &dyn std::error::Error) -> Error {
    let mut result = Error::from_reason(error.to_string());
    if let Some(cause) = error.source() {
        result.set_cause(engine_error_to_napi(cause));
    }
    result
}

fn resolve_ack(reply: Reply) {
    reply.resolve(Box::new(|_| Ok(Either::A(()))));
}

fn resolve_read(reply: Reply, batch: Option<EngineBatch>) {
    reply.resolve(Box::new(move |_| Ok(Either::B(batch.map(Into::into)))));
}

#[napi]
pub struct FastqSequenceSorter {
    worker: Arc<SortWorker>,
}

#[napi(object)]
pub struct FastqRunCodecConfig {
    pub sequence: Option<String>,
    pub quality: Option<String>,
    pub name: Option<String>,
}

#[napi(object)]
pub struct FastqSequenceSorterConfig {
    pub order: String,
    pub memory_budget: Option<u32>,
    pub temp_dir: Option<String>,
    pub spill_compression: Option<String>,
    pub dedup: Option<String>,
    pub memory: bool,
    pub fasta: bool,
    pub by: Option<String>,
    pub quality_encoding: Option<String>,
    pub codec: Option<FastqRunCodecConfig>,
}

enum SortPlan {
    Memory {
        format: SortFormat,
        by: SortBy,
        descending: bool,
        dedup: Option<DedupBy>,
    },
    External {
        options: ExternalSortOptions,
        dedup: Option<DedupBy>,
    },
}

impl SortPlan {
    fn run(self, worker: &SortWorker) -> Result<Option<EngineBatch>, EngineError> {
        match self {
            Self::Memory {
                format,
                by,
                descending,
                dedup,
            } => {
                let mut sorter = MemorySequenceSorter::new(format, by, descending, dedup)?;
                worker.run_memory(&mut sorter)
            }
            Self::External { options, dedup } => worker.run_external(options, dedup),
        }
    }
}

impl FastqSequenceSorterConfig {
    fn into_plan(self) -> napi::Result<SortPlan> {
        let FastqSequenceSorterConfig {
            order,
            memory_budget,
            temp_dir,
            spill_compression,
            dedup,
            memory,
            fasta,
            by,
            quality_encoding,
            codec,
        } = self;
        let descending = match order.as_str() {
            "asc" => false,
            "desc" => true,
            _ => {
                return Err(Error::from_reason(format!(
                    "unknown sequence sort order: {order}"
                )))
            }
        };
        let format = if fasta {
            SortFormat::Fasta
        } else {
            SortFormat::Fastq
        };
        if fasta
            && (quality_encoding.is_some() || codec.as_ref().is_some_and(|c| c.quality.is_some()))
        {
            return Err(Error::from_reason(
                "[validation] FASTA sorting does not accept a quality encoding or codec",
            ));
        }
        if memory
            && (memory_budget.is_some()
                || temp_dir.is_some()
                || codec.is_some()
                || spill_compression.is_some())
        {
            return Err(Error::from_reason(
                "[validation] memory sorting does not accept external spill settings",
            ));
        }
        let encoding = quality_encoding.as_deref().unwrap_or("phred33");
        let by = SortBy::parse(by.as_deref().unwrap_or("sequence"), encoding)
            .map_err(|error| engine_error_to_napi(&error))?;
        by.validate_format(format)
            .map_err(|error| engine_error_to_napi(&error))?;

        let dedup = dedup
            .as_deref()
            .map(DedupBy::parse)
            .transpose()
            .map_err(|error| engine_error_to_napi(&error))?;

        if memory {
            return Ok(SortPlan::Memory {
                format,
                by,
                descending,
                dedup,
            });
        }

        let codecs = if let Some(codec) = codec {
            RunCodecs::parse(
                codec.sequence.as_deref().unwrap_or("raw"),
                codec.quality.as_deref().unwrap_or("raw"),
                codec.name.as_deref().unwrap_or("raw"),
                by,
                encoding,
            )
            .map_err(|error| engine_error_to_napi(&error))?
        } else {
            RunCodecs::default()
        };
        Ok(SortPlan::External {
            options: ExternalSortOptions {
                format,
                descending,
                by,
                codecs,
                spill: SpillOptions::parse(memory_budget, temp_dir, spill_compression)
                    .map_err(|error| engine_error_to_napi(&error))?,
            },
            dedup,
        })
    }
}

#[napi]
impl FastqSequenceSorter {
    #[napi(factory)]
    pub fn create(env: Env, config: FastqSequenceSorterConfig) -> napi::Result<Self> {
        let plan = config.into_plan()?;
        let worker = SortWorker::spawn(env, plan)?;
        Ok(Self { worker })
    }

    #[napi(ts_return_type = "Promise<void>")]
    #[allow(
        clippy::too_many_arguments,
        reason = "Match the existing packed FASTQ ABI"
    )]
    pub fn push_batch<'env>(
        &self,
        env: &'env Env,
        name_data: &[u8],
        name_offsets: &[u32],
        description_data: &[u8],
        description_offsets: &[u32],
        sequence_data: &[u8],
        sequence_offsets: &[u32],
        quality_data: &[u8],
        quality_offsets: &[u32],
        count: u32,
    ) -> napi::Result<Object<'env>> {
        self.submit_input(env, |storage| {
            let mut batch = storage.take().unwrap_or_else(EngineBatch::empty);
            batch.count = count;
            for (dest, source) in [
                (&mut batch.name_data, name_data),
                (&mut batch.description_data, description_data),
                (&mut batch.sequence_data, sequence_data),
                (&mut batch.quality_data, quality_data),
            ] {
                dest.clear();
                dest.extend_from_slice(source);
            }
            for (dest, source) in [
                (&mut batch.name_offsets, name_offsets),
                (&mut batch.description_offsets, description_offsets),
                (&mut batch.sequence_offsets, sequence_offsets),
                (&mut batch.quality_offsets, quality_offsets),
            ] {
                dest.clear();
                dest.extend_from_slice(source);
            }
            InputCommand::Push(batch)
        })
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn finish_input<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.submit_input(env, |_| InputCommand::Finish)
    }

    #[napi(ts_return_type = "Promise<FastqBatch | null>")]
    pub fn read_batch<'env>(&self, env: &'env Env, max_records: u32) -> napi::Result<Object<'env>> {
        if max_records == 0 {
            return Err(Error::from_reason(
                "sequence sort: read limit must be positive",
            ));
        }
        let mut state = self.lock_for_submission()?;
        let released = state.released;
        let Mailbox::Output(pending) = &mut state.mailbox else {
            return Err(engine_error_to_napi(&invalid_transition()));
        };

        let (reply, promise) = env.create_deferred::<Response, Resolver>()?;
        if released {
            drop(state);
            resolve_read(reply, None);
        } else {
            *pending = Some(max_records.min(OUTPUT_RECORDS));
            state.reply = Some(reply);
            self.worker.changed.notify_one();
        }
        Ok(promise)
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn close<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        let (reply, promise) = env.create_deferred::<Response, Resolver>()?;
        let mut state = self.worker.lock();
        self.worker.closing.store(true, Ordering::Relaxed);
        if state.released {
            drop(state);
            resolve_ack(reply);
        } else {
            state.close_replies.push(reply);
            self.worker.changed.notify_all();
        }
        Ok(promise)
    }
}

impl Drop for FastqSequenceSorter {
    fn drop(&mut self) {
        self.worker.request_close();
    }
}

impl FastqSequenceSorter {
    fn lock_for_submission(&self) -> napi::Result<MutexGuard<'_, State>> {
        let state = self.worker.lock();
        self.worker
            .check_open()
            .map_err(|error| engine_error_to_napi(&error))?;
        if let Some(error) = &state.failure {
            return Err(engine_error_to_napi(error.as_ref()));
        }
        if state.reply.is_some() {
            return Err(Error::from_reason(
                "sequence sort operation already in flight",
            ));
        }
        Ok(state)
    }

    fn submit_input<'env>(
        &self,
        env: &'env Env,
        command: impl FnOnce(&mut Option<EngineBatch>) -> InputCommand,
    ) -> napi::Result<Object<'env>> {
        let mut state = self.lock_for_submission()?;
        let State {
            mailbox,
            input_storage,
            reply: pending_reply,
            ..
        } = &mut *state;
        let Mailbox::Input(pending) = mailbox else {
            return Err(engine_error_to_napi(&invalid_transition()));
        };

        let (reply, promise) = env.create_deferred::<Response, Resolver>()?;
        *pending = Some(command(input_storage));
        *pending_reply = Some(reply);
        self.worker.changed.notify_one();
        Ok(promise)
    }
}

impl SortWorker {
    fn register(self: &Arc<Self>, env: &Env) -> napi::Result<()> {
        let key = env.raw().addr();
        WORKERS.with(|workers| {
            let mut workers = workers.borrow_mut();
            let active = if let Some(active) = workers.get(&key) {
                Rc::clone(active)
            } else {
                let active = EnvironmentWorkers::default();
                env.add_env_cleanup_hook(Rc::clone(&active), move |active| {
                    for worker in active.borrow().iter().filter_map(Weak::upgrade) {
                        worker.request_close();
                        let mut state = worker.lock();
                        while !state.stopped {
                            state = worker.wait(state);
                        }
                    }
                    let _ = WORKERS.try_with(|workers| workers.borrow_mut().remove(&key));
                })?;
                workers.insert(key, Rc::clone(&active));
                active
            };
            let mut active = active.borrow_mut();
            active.retain(|weak| weak.upgrade().is_some_and(|worker| !worker.lock().stopped));
            active.push(Arc::downgrade(self));
            Ok(())
        })
    }

    fn spawn(env: Env, plan: SortPlan) -> napi::Result<Arc<Self>> {
        let worker = Arc::new(Self::default());
        worker.register(&env)?;

        let backing = Arc::clone(&worker);
        thread::Builder::new()
            .name("genotype-fastq-sort".into())
            .spawn(move || {
                let result = plan.run(&backing);
                backing.finish(result);
            })
            .map_err(|error| Error::from_reason(error.to_string()))?;

        Ok(worker)
    }

    fn run_external(
        &self,
        options: ExternalSortOptions,
        dedup: Option<DedupBy>,
    ) -> Result<Option<EngineBatch>, EngineError> {
        let output = {
            let mut arena = SeqRecordArena::new();
            let mut sorter = ExternalSequenceSorter::new(options, &mut arena);

            self.receive_input(|batch| {
                sorter.push_batch(&batch)?;
                self.lock().input_storage = Some(batch);
                Ok(())
            })?;

            sorter.begin_output()?
        };

        self.acknowledge_finish()?;

        let mut drain = ExternalBatchDrain::new(self, dedup);
        output.visit(|fields| drain.accept(fields))?;
        Ok(drain.remaining())
    }

    // The worker owns the input protocol; the destination owns batch storage.
    fn receive_input(
        &self,
        mut push: impl FnMut(EngineBatch) -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        loop {
            match self.receive(Mailbox::take_input)? {
                InputCommand::Push(batch) => {
                    push(batch)?;
                    self.publish(None)?;
                }
                InputCommand::Finish => return Ok(()),
            }
        }
    }

    fn acknowledge_finish(&self) -> Result<(), EngineError> {
        let mut state = self.lock();
        self.check_open()?;
        let reply = state.reply.take().ok_or_else(invalid_transition)?;
        state.mailbox = Mailbox::Output(None);
        state.input_storage = None;
        drop(state);

        resolve_ack(reply);
        Ok(())
    }

    fn run_memory(
        &self,
        sorter: &mut MemorySequenceSorter,
    ) -> Result<Option<EngineBatch>, EngineError> {
        self.receive_input(|batch| sorter.push_batch(batch))?;
        sorter.finish_input()?;
        self.acknowledge_finish()?;

        loop {
            let limit = self.receive(Mailbox::take_read)?;

            match sorter.read_batch(limit)? {
                Some(batch) => self.publish(Some(batch))?,
                None => return Ok(None),
            }
        }
    }
}

struct ExternalBatchDrain<'a> {
    worker: &'a SortWorker,
    dedup: Option<AdjacentRecords>,
    batch: SortOutputBatch,
    limit: u32,
}

impl<'a> ExternalBatchDrain<'a> {
    fn new(worker: &'a SortWorker, dedup: Option<DedupBy>) -> Self {
        Self {
            worker,
            dedup: dedup.map(AdjacentRecords::new),
            batch: SortOutputBatch::default(),
            limit: 0,
        }
    }

    fn accept(&mut self, fields: [&[u8]; 4]) -> Result<(), EngineError> {
        self.worker.check_open()?;
        if self
            .dedup
            .as_mut()
            .is_some_and(|filter| !filter.accept(fields))
        {
            return Ok(());
        }

        let row_bytes = SortOutputBatch::row_bytes(fields).ok_or_else(|| {
            EngineError::InvalidArgument("sequence sort: output record too large".into())
        })?;
        if self.batch.needs_rollover(row_bytes) {
            self.publish_batch()?;
        }
        if self.limit == 0 {
            self.limit = self.worker.receive(Mailbox::take_read)?;
        }

        self.batch.push(fields, row_bytes)?;
        if self.batch.is_full(self.limit) {
            self.publish_batch()?;
        }
        Ok(())
    }

    fn publish_batch(&mut self) -> Result<(), EngineError> {
        let batch = std::mem::take(&mut self.batch)
            .into_batch()
            .ok_or_else(invalid_transition)?;
        self.worker.publish(Some(batch))?;
        self.limit = 0;
        Ok(())
    }

    fn remaining(self) -> Option<EngineBatch> {
        self.batch.into_batch()
    }
}
