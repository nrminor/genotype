//! Promise-based worker for paired FASTQ sorting.
use crate::fastq::FastqBatch;
use genotype_engine::{
    fastq::FastqBatch as EngineFastqBatch,
    sequence_sort::{PairBatch as EnginePairBatch, PairedSequenceSorter},
};
use napi::{
    bindgen_prelude::{Buffer, Either, FromNapiValue, Object},
    Env, Error, JsDeferred,
};
use napi_derive::napi;
use std::{
    cell::RefCell,
    collections::HashMap,
    path::PathBuf,
    rc::Rc,
    sync::{mpsc, Arc, Condvar, Mutex, PoisonError, Weak},
    thread,
};

#[napi(object)]
pub struct PairBatch {
    pub pair_id_data: Buffer,
    pub pair_id_offsets: Vec<u32>,
    pub r1_present: Buffer,
    pub r2_present: Buffer,
    pub r1_description_present: Buffer,
    pub r2_description_present: Buffer,
    pub r1_encoding: Buffer,
    pub r2_encoding: Buffer,
    pub r1: FastqBatch,
    pub r2: FastqBatch,
}
fn input_fastq(b: FastqBatch) -> EngineFastqBatch {
    EngineFastqBatch {
        count: b.count,
        name_data: b.name_data.to_vec(),
        name_offsets: b.name_offsets,
        description_data: b.description_data.to_vec(),
        description_offsets: b.description_offsets,
        sequence_data: b.sequence_data.to_vec(),
        sequence_offsets: b.sequence_offsets,
        quality_data: b.quality_data.to_vec(),
        quality_offsets: b.quality_offsets,
    }
}
impl From<PairBatch> for EnginePairBatch {
    fn from(b: PairBatch) -> Self {
        Self {
            pair_id_data: b.pair_id_data.to_vec(),
            pair_id_offsets: b.pair_id_offsets,
            r1_present: b.r1_present.to_vec(),
            r2_present: b.r2_present.to_vec(),
            r1_description_present: b.r1_description_present.to_vec(),
            r2_description_present: b.r2_description_present.to_vec(),
            r1_encoding: b.r1_encoding.to_vec(),
            r2_encoding: b.r2_encoding.to_vec(),
            r1: input_fastq(b.r1),
            r2: input_fastq(b.r2),
        }
    }
}
impl From<EnginePairBatch> for PairBatch {
    fn from(b: EnginePairBatch) -> Self {
        Self {
            pair_id_data: b.pair_id_data.into(),
            pair_id_offsets: b.pair_id_offsets,
            r1_present: b.r1_present.into(),
            r2_present: b.r2_present.into(),
            r1_description_present: b.r1_description_present.into(),
            r2_description_present: b.r2_description_present.into(),
            r1_encoding: b.r1_encoding.into(),
            r2_encoding: b.r2_encoding.into(),
            r1: b.r1.into(),
            r2: b.r2.into(),
        }
    }
}
type Response = Either<(), Option<PairBatch>>;
type Resolver = Box<dyn FnOnce(Env) -> napi::Result<Response> + Send>;
type Reply = JsDeferred<Response, Resolver>;
enum Command {
    Push(Box<EnginePairBatch>, Reply),
    Finish(Reply),
    Read(u32, Reply),
    Close(Option<Reply>),
}
enum Completion {
    Open,
    Close(Option<Reply>),
}
fn unsent(error: mpsc::TrySendError<Command>) -> Command {
    match error {
        mpsc::TrySendError::Full(command) | mpsc::TrySendError::Disconnected(command) => command,
    }
}

type EnvironmentWorkers = Rc<RefCell<Vec<Weak<Worker>>>>;
thread_local! { static WORKERS: RefCell<HashMap<usize, EnvironmentWorkers>> = RefCell::default(); }
#[derive(Default, PartialEq, Eq)]
enum RequestState {
    #[default]
    Idle,
    Running,
    AwaitingReply,
}
#[derive(Default)]
struct WorkerState {
    request: RequestState,
    closing: bool,
    stopped: bool,
    close_reply: Option<Reply>,
}
struct Worker {
    sender: mpsc::SyncSender<Command>,
    state: Mutex<WorkerState>,
    changed: Condvar,
}
impl Worker {
    fn reserve(&self) -> napi::Result<()> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.closing || state.stopped {
            return Err(Error::from_reason("paired sorter is closed"));
        }
        if state.request != RequestState::Idle {
            return Err(Error::from_reason(
                "paired sorter operation already in flight",
            ));
        }
        state.request = RequestState::Running;
        Ok(())
    }

    fn complete_operation(&self) -> Completion {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.request = RequestState::AwaitingReply;
        if state.closing {
            Completion::Close(state.close_reply.take())
        } else {
            Completion::Open
        }
    }

    fn release_busy(&self) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .request = RequestState::Idle;
    }

    fn cancel_reservation(&self) {
        let completion = self.complete_operation();
        self.release_busy();
        if let Completion::Close(reply) = completion {
            if let Err(error) = self.sender.try_send(Command::Close(reply)) {
                if let Command::Close(Some(reply)) = unsent(error) {
                    reply.reject(Error::from_reason("paired sorter is closed"));
                }
            }
        }
    }

    fn request_shutdown(&self) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.closing || state.stopped {
            return;
        }
        state.closing = true;
        if state.request != RequestState::Running {
            let _ = self.sender.try_send(Command::Close(None));
        }
    }

    fn terminate_for_environment(&self) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.stopped {
            return;
        }
        state.closing = true;
        // A JS getter can initiate environment teardown while a reservation has
        // not yet reached the worker. Wake it even in that case.
        let _ = self.sender.try_send(Command::Close(None));
    }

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
                        worker.terminate_for_environment();
                        let mut state = worker.state.lock().unwrap_or_else(PoisonError::into_inner);
                        while !state.stopped {
                            state = worker
                                .changed
                                .wait(state)
                                .unwrap_or_else(PoisonError::into_inner);
                        }
                    }
                    let _ = WORKERS.try_with(|workers| workers.borrow_mut().remove(&key));
                })?;
                workers.insert(key, Rc::clone(&active));
                active
            };
            let mut active = active.borrow_mut();
            active.retain(|worker| {
                worker.upgrade().is_some_and(|w| {
                    !w.state
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .stopped
                })
            });
            active.push(Arc::downgrade(self));
            Ok(())
        })
    }
}
#[napi]
pub struct PairedFastqSequenceSorter {
    worker: Arc<Worker>,
}
#[napi]
impl PairedFastqSequenceSorter {
    #[napi(factory)]
    pub fn create(
        env: Env,
        descending: bool,
        memory: bool,
        memory_budget: Option<u32>,
        temp_dir: Option<String>,
    ) -> napi::Result<Self> {
        if memory && (memory_budget.is_some() || temp_dir.is_some()) {
            return Err(Error::from_reason(
                "memory sorting does not accept spill settings",
            ));
        }
        if memory_budget == Some(0) {
            return Err(Error::from_reason("memory budget must be positive"));
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        let worker = Arc::new(Worker {
            sender,
            state: Mutex::new(WorkerState::default()),
            changed: Condvar::new(),
        });
        worker.register(&env)?;
        let backing = Arc::clone(&worker);
        thread::Builder::new()
            .name("genotype-pair-sort".into())
            .spawn(move || {
                let mut sorter = if memory {
                    PairedSequenceSorter::memory(descending)
                } else {
                    PairedSequenceSorter::external(
                        descending,
                        memory_budget.unwrap_or(1024 * 1024 * 1024) as usize,
                        temp_dir.map(PathBuf::from),
                    )
                };
                let mut failed = false;
                while let Ok(command) = receiver.recv() {
                    if !process_command(&mut sorter, &mut failed, &backing, command) {
                        break;
                    }
                }
                backing
                    .state
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .stopped = true;
                backing.changed.notify_all();
            })
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(Self { worker })
    }
    /// Rejects overlapping push, finish and read calls before inspecting batch fields.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn push_batch<'a>(
        &self,
        env: &'a Env,
        #[napi(ts_arg_type = "PairBatch")] batch: Object<'a>,
    ) -> napi::Result<Object<'a>> {
        self.worker.reserve()?;
        let input = parse_pair_batch(&batch);
        self.submit_reserved(
            env,
            input.map(|batch| move |reply| Command::Push(Box::new(batch), reply)),
        )
    }
    #[napi(ts_return_type = "Promise<void>")]
    pub fn finish_input<'a>(&self, env: &'a Env) -> napi::Result<Object<'a>> {
        self.worker.reserve()?;
        self.submit_reserved(env, Ok(Command::Finish))
    }
    #[napi(ts_return_type = "Promise<PairBatch | null>")]
    pub fn read_batch<'a>(&self, env: &'a Env, limit: u32) -> napi::Result<Object<'a>> {
        self.worker.reserve()?;
        self.submit_reserved(env, Ok(|reply| Command::Read(limit, reply)))
    }
    /// Close is accepted during a request and resolves after its resources are released.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn close<'a>(&self, env: &'a Env) -> napi::Result<Object<'a>> {
        let mut state = self
            .worker
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if state.closing || state.stopped {
            return Err(Error::from_reason("paired sorter is closed"));
        }
        let (reply, promise) = env.create_deferred::<Response, Resolver>()?;
        state.closing = true;
        if state.request == RequestState::Running {
            state.close_reply = Some(reply);
        } else if let Err(error) = self.worker.sender.try_send(Command::Close(Some(reply))) {
            if let Command::Close(Some(reply)) = unsent(error) {
                reply.reject(Error::from_reason("paired sorter is closed"));
            }
        }
        Ok(promise)
    }
}
impl PairedFastqSequenceSorter {
    fn submit_reserved<'a>(
        &self,
        env: &'a Env,
        make: napi::Result<impl FnOnce(Reply) -> Command>,
    ) -> napi::Result<Object<'a>> {
        let result = (|| {
            let make = make?;
            let (reply, promise) = env.create_deferred::<Response, Resolver>()?;
            if let Err(error) = self.worker.sender.try_send(make(reply)) {
                match unsent(error) {
                    Command::Push(_, reply) | Command::Finish(reply) | Command::Read(_, reply) => {
                        reply.reject(Error::from_reason("paired sorter is closed"));
                    }
                    Command::Close(_) => unreachable!(),
                }
                self.worker.cancel_reservation();
                return Ok(promise);
            }
            Ok(promise)
        })();
        if result.is_err() {
            self.worker.cancel_reservation();
        }
        result
    }
}
impl Drop for PairedFastqSequenceSorter {
    fn drop(&mut self) {
        self.worker.request_shutdown();
    }
}

fn required<T: FromNapiValue>(object: &Object<'_>, field: &str) -> napi::Result<T> {
    object
        .get(field)?
        .ok_or_else(|| Error::from_reason(format!("missing paired batch field: {field}")))
}
fn parse_pair_batch(object: &Object<'_>) -> napi::Result<EnginePairBatch> {
    let batch = PairBatch {
        pair_id_data: required(object, "pairIdData")?,
        pair_id_offsets: required(object, "pairIdOffsets")?,
        r1_present: required(object, "r1Present")?,
        r2_present: required(object, "r2Present")?,
        r1_description_present: required(object, "r1DescriptionPresent")?,
        r2_description_present: required(object, "r2DescriptionPresent")?,
        r1_encoding: required(object, "r1Encoding")?,
        r2_encoding: required(object, "r2Encoding")?,
        r1: required(object, "r1")?,
        r2: required(object, "r2")?,
    };
    Ok(batch.into())
}

enum OperationOutput {
    Ack,
    Batch(Option<Box<EnginePairBatch>>),
}

fn process_command(
    sorter: &mut PairedSequenceSorter,
    failed: &mut bool,
    worker: &Arc<Worker>,
    command: Command,
) -> bool {
    let (reply, result) = match command {
        Command::Close(reply) => {
            sorter.close();
            if let Some(reply) = reply {
                settle_ack(reply, Ok(()));
            }
            return false;
        }
        Command::Push(batch, reply) => (
            reply,
            run_if_open(failed, || sorter.push_batch(*batch)).map(|()| OperationOutput::Ack),
        ),
        Command::Finish(reply) => (
            reply,
            run_if_open(failed, || sorter.finish_input()).map(|()| OperationOutput::Ack),
        ),
        Command::Read(limit, reply) => (
            reply,
            run_if_open(failed, || sorter.read_batch(limit as usize))
                .map(|batch| OperationOutput::Batch(batch.map(Box::new))),
        ),
    };
    let close = worker.complete_operation();
    let worker = Arc::clone(worker);
    reply.resolve(Box::new(move |_| {
        worker.release_busy();
        match result {
            Ok(OperationOutput::Ack) => Ok(Either::A(())),
            Ok(OperationOutput::Batch(batch)) => Ok(Either::B(batch.map(|item| (*item).into()))),
            Err(error) => Err(Error::from_reason(error)),
        }
    }));
    finish_close(sorter, close)
}

fn finish_close(sorter: &mut PairedSequenceSorter, close: Completion) -> bool {
    let Completion::Close(reply) = close else {
        return true;
    };
    sorter.close();
    if let Some(reply) = reply {
        settle_ack(reply, Ok(()));
    }
    false
}

fn run_if_open<T>(
    failed: &mut bool,
    run: impl FnOnce() -> Result<T, genotype_engine::EngineError>,
) -> Result<T, String> {
    if *failed {
        return Err("sorter previously failed".into());
    }
    let result = run().map_err(|error| error.to_string());
    *failed = result.is_err();
    result
}

fn settle_ack(reply: Reply, result: Result<(), String>) {
    match result {
        Ok(()) => reply.resolve(Box::new(|_| Ok(Either::A(())))),
        Err(e) => reply.reject(Error::from_reason(e)),
    }
}
