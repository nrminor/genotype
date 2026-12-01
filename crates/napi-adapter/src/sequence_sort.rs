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
        DedupBy, FastqSequenceSortOptions, FastqSequenceSorter as EngineSorter,
        MemorySequenceSorter, RawSortBy, SeqRecordArena, SortFormat,
    },
    EngineError,
};
use napi::{
    bindgen_prelude::{Either, Object},
    Env, Error, JsDeferred,
};
use napi_derive::napi;

use crate::fastq::FastqBatch;

const OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const OUTPUT_RECORDS: u32 = 8192;

type Response = Either<(), Option<FastqBatch>>;
type Resolver = Box<dyn FnOnce(Env) -> napi::Result<Response> + Send>;
type Reply = JsDeferred<Response, Resolver>;
type EnvironmentWorkers = Rc<RefCell<Vec<Weak<Worker>>>>;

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
struct Worker {
    state: Mutex<State>,
    changed: Condvar,
    closing: AtomicBool,
}

impl Worker {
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
                Err(error) => reply.reject(napi_error(&error)),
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

fn register_worker(env: &Env, worker: &Arc<Worker>) -> napi::Result<()> {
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
        active.push(Arc::downgrade(worker));
        Ok(())
    })
}

fn invalid_transition() -> EngineError {
    EngineError::InvalidArgument("invalid sequence sort lifecycle transition".into())
}

fn napi_error(error: &EngineError) -> Error {
    fn convert(error: &dyn std::error::Error) -> Error {
        let mut result = Error::from_reason(error.to_string());
        if let Some(cause) = error.source() {
            result.set_cause(convert(cause));
        }
        result
    }
    convert(error)
}

fn resolve_ack(reply: Reply) {
    reply.resolve(Box::new(|_| Ok(Either::A(()))));
}

fn resolve_read(reply: Reply, batch: Option<EngineBatch>) {
    reply.resolve(Box::new(move |_| Ok(Either::B(batch.map(Into::into)))));
}

#[napi]
pub struct FastqSequenceSorter {
    worker: Arc<Worker>,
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
}

#[napi]
impl FastqSequenceSorter {
    #[napi(factory)]
    pub fn create(env: Env, config: FastqSequenceSorterConfig) -> napi::Result<Self> {
        let FastqSequenceSorterConfig {
            order,
            memory_budget,
            temp_dir,
            dedup,
            memory,
            fasta,
            by,
        } = config;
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
        if memory && (memory_budget.is_some() || temp_dir.is_some()) {
            return Err(Error::from_reason(
                "[validation] memory sorting does not accept external spill settings",
            ));
        }
        let options = FastqSequenceSortOptions {
            descending,
            by: RawSortBy::parse(by.as_deref().unwrap_or("sequence"))
                .map_err(|error| napi_error(&error))?,
            memory_budget: memory_budget.unwrap_or(1024 * 1024 * 1024) as usize,
            temp_dir: temp_dir.map(PathBuf::from),
            dedup: dedup
                .as_deref()
                .map(DedupBy::parse)
                .transpose()
                .map_err(|error| napi_error(&error))?,
        };
        let worker = Arc::new(Worker::default());
        register_worker(&env, &worker)?;
        let backing = Arc::clone(&worker);
        thread::Builder::new()
            .name("genotype-fastq-sort".into())
            .spawn(move || {
                let result = if memory {
                    run_memory(&backing, format, &options)
                } else {
                    run(&backing, options)
                };
                backing.finish(result);
            })
            .map_err(|error| Error::from_reason(error.to_string()))?;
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
            let mut batch = state.input_storage.take().unwrap_or_else(empty_batch);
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
            .map_err(|error| napi_error(&error))?;
        if let Some(error) = &state.failure {
            return Err(napi_error(error));
        }
        if state.reply.is_some() {
            return Err(Error::from_reason(
                "sequence sort operation already in flight",
            ));
        }
        if reading != state.ready {
            return Err(napi_error(&invalid_transition()));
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

fn run(
    worker: &Worker,
    options: FastqSequenceSortOptions,
) -> Result<Option<EngineBatch>, EngineError> {
    let mut arena = SeqRecordArena::new();
    let mut sorter = EngineSorter::new(options, &mut arena);
    loop {
        match worker.receive()? {
            Command::Push(batch) => {
                sorter.push_batch(&batch)?;
                worker.lock().input_storage = Some(batch);
                worker.publish(None)?;
            }
            Command::Finish => break,
            Command::Read(_) => return Err(invalid_transition()),
        }
    }

    let mut batch = empty_batch();
    let mut limit = 0;
    let mut bytes = 16usize;
    sorter.finish_input(
        || begin_output(worker),
        |fields| {
            worker.check_open()?;
            let extra = fields
                .iter()
                .try_fold(16usize, |n, field| n.checked_add(field.len()))
                .ok_or_else(|| {
                    EngineError::InvalidArgument("sequence sort: output record too large".into())
                })?;
            if batch.count != 0 && bytes.saturating_add(extra) > OUTPUT_BYTES {
                worker.publish(Some(std::mem::replace(&mut batch, empty_batch())))?;
                limit = 0;
                bytes = 16;
            }
            if limit == 0 {
                let Command::Read(records) = worker.receive()? else {
                    return Err(invalid_transition());
                };
                limit = records;
            }
            append(&mut batch, fields)?;
            bytes = bytes.saturating_add(extra);
            if batch.count == limit || bytes >= OUTPUT_BYTES {
                worker.publish(Some(std::mem::replace(&mut batch, empty_batch())))?;
                limit = 0;
                bytes = 16;
            }
            Ok(())
        },
    )?;
    Ok((batch.count != 0).then_some(batch))
}

fn begin_output(worker: &Worker) -> Result<(), EngineError> {
    let mut state = worker.lock();
    state.ready = true;
    state.input_storage = None;
    drop(state);
    worker.publish(None)
}

fn run_memory(
    worker: &Worker,
    format: SortFormat,
    options: &FastqSequenceSortOptions,
) -> Result<Option<EngineBatch>, EngineError> {
    let mut sorter =
        MemorySequenceSorter::new(format, options.by, options.descending, options.dedup);
    loop {
        match worker.receive()? {
            Command::Push(batch) => {
                sorter.push_batch(batch)?;
                worker.publish(None)?;
            }
            Command::Finish => {
                sorter.finish_input()?;
                begin_output(worker)?;
            }
            Command::Read(limit) => match sorter.read_batch(limit)? {
                Some(batch) => worker.publish(Some(batch))?,
                None => return Ok(None),
            },
        }
    }
}

fn empty_batch() -> EngineBatch {
    EngineBatch {
        count: 0,
        name_data: Vec::new(),
        name_offsets: vec![0],
        description_data: Vec::new(),
        description_offsets: vec![0],
        sequence_data: Vec::new(),
        sequence_offsets: vec![0],
        quality_data: Vec::new(),
        quality_offsets: vec![0],
    }
}

fn append(batch: &mut EngineBatch, fields: [&[u8]; 4]) -> Result<(), EngineError> {
    for ((data, offsets), field) in [
        (&mut batch.name_data, &mut batch.name_offsets),
        (&mut batch.description_data, &mut batch.description_offsets),
        (&mut batch.sequence_data, &mut batch.sequence_offsets),
        (&mut batch.quality_data, &mut batch.quality_offsets),
    ]
    .into_iter()
    .zip(fields)
    {
        let offset = data
            .len()
            .checked_add(field.len())
            .and_then(|len| u32::try_from(len).ok())
            .ok_or_else(|| {
                EngineError::InvalidArgument("sequence sort: output exceeds u32 offsets".into())
            })?;
        data.extend_from_slice(field);
        offsets.push(offset);
    }
    batch.count += 1;
    Ok(())
}
