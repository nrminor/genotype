//! Node/Bun bindings for the native FASTQ sorter.

use std::{
    cell::RefCell,
    collections::HashMap,
    path::PathBuf,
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
        AdjacentRecords, DedupBy, FastqSequenceSortOptions, FastqSequenceSorter as EngineSorter,
        MemorySequenceSorter, RunCodecs, SeqRecordArena, SortBy, SortFormat, SortOutputBatch,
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

enum Command {
    Push(EngineBatch),
    Finish,
    Read(u32),
}

#[derive(Default)]
struct State {
    command: Option<Command>,
    // Kept in the slot until the command settles, even after the worker takes it.
    reply: Option<Reply>,
    close_replies: Vec<Reply>,
    input_storage: Option<EngineBatch>,
    ready: bool,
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

    fn receive(&self) -> Result<Command, EngineError> {
        let mut state = self.lock();
        loop {
            self.check_open()?;
            if let Some(command) = state.command.take() {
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
        state.command = None;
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
        options: FastqSequenceSortOptions,
        dedup: Option<DedupBy>,
    },
}

impl FastqSequenceSorterConfig {
    fn into_plan(self) -> napi::Result<SortPlan> {
        let FastqSequenceSorterConfig {
            order,
            memory_budget,
            temp_dir,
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
        if format == SortFormat::Fasta && !memory {
            return Err(Error::from_reason(
                "[validation] external sorting does not support FASTA",
            ));
        }
        if memory && (memory_budget.is_some() || temp_dir.is_some() || codec.is_some()) {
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
            options: FastqSequenceSortOptions {
                descending,
                by,
                codecs,
                memory_budget: memory_budget.unwrap_or(1024 * 1024 * 1024) as usize,
                temp_dir: temp_dir.map(PathBuf::from),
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
        self.submit(env, false, |state| {
            let mut batch = state
                .input_storage
                .take()
                .unwrap_or_else(EngineBatch::empty);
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
            Command::Push(batch)
        })
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn finish_input<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.submit(env, false, |_| Command::Finish)
    }

    #[napi(ts_return_type = "Promise<FastqBatch | null>")]
    pub fn read_batch<'env>(&self, env: &'env Env, max_records: u32) -> napi::Result<Object<'env>> {
        if max_records == 0 {
            return Err(Error::from_reason(
                "sequence sort: read limit must be positive",
            ));
        }
        self.submit(env, true, |_| {
            Command::Read(max_records.min(OUTPUT_RECORDS))
        })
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
    fn submit<'env>(
        &self,
        env: &'env Env,
        reading: bool,
        command: impl FnOnce(&mut State) -> Command,
    ) -> napi::Result<Object<'env>> {
        let mut state = self.worker.lock();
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
        if reading != state.ready {
            return Err(engine_error_to_napi(&invalid_transition()));
        }
        let (reply, promise) = env.create_deferred::<Response, Resolver>()?;
        if state.released {
            drop(state);
            resolve_read(reply, None);
        } else {
            state.command = Some(command(&mut state));
            state.reply = Some(reply);
            self.worker.changed.notify_one();
        }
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
                let result = match plan {
                    SortPlan::Memory {
                        format,
                        by,
                        descending,
                        dedup,
                    } => backing.run_memory(format, by, descending, dedup),
                    SortPlan::External { options, dedup } => backing.run_external(options, dedup),
                };
                backing.finish(result);
            })
            .map_err(|error| Error::from_reason(error.to_string()))?;

        Ok(worker)
    }

    fn run_external(
        &self,
        options: FastqSequenceSortOptions,
        dedup: Option<DedupBy>,
    ) -> Result<Option<EngineBatch>, EngineError> {
        let output = {
            let mut arena = SeqRecordArena::new();
            let mut sorter = EngineSorter::new(options, &mut arena);

            loop {
                match self.receive()? {
                    Command::Push(batch) => {
                        sorter.push_batch(&batch)?;
                        self.lock().input_storage = Some(batch);
                        self.publish(None)?;
                    }
                    Command::Finish => break,
                    Command::Read(_) => return Err(invalid_transition()),
                }
            }

            sorter.begin_output()?
        };

        self.acknowledge_finish()?;

        let mut drain = ExternalBatchDrain::new(self, dedup);
        output.visit(|fields| drain.accept(fields))?;
        Ok(drain.remaining())
    }

    fn acknowledge_finish(&self) -> Result<(), EngineError> {
        {
            let mut state = self.lock();
            state.ready = true;
            state.input_storage = None;
        }
        self.publish(None)
    }

    fn run_memory(
        &self,
        format: SortFormat,
        by: SortBy,
        descending: bool,
        dedup: Option<DedupBy>,
    ) -> Result<Option<EngineBatch>, EngineError> {
        let mut sorter = MemorySequenceSorter::new(format, by, descending, dedup)?;

        loop {
            match self.receive()? {
                Command::Push(batch) => {
                    sorter.push_batch(batch)?;
                    self.publish(None)?;
                }
                Command::Finish => {
                    sorter.finish_input()?;
                    self.acknowledge_finish()?;
                }
                Command::Read(limit) => match sorter.read_batch(limit)? {
                    Some(batch) => self.publish(Some(batch))?,
                    None => return Ok(None),
                },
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
            let Command::Read(records) = self.worker.receive()? else {
                return Err(invalid_transition());
            };
            self.limit = records;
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
