//! Promise-based worker for paired FASTQ sorting.
use genotype_engine::{
    fastq::FastqBatch as EngineFastqBatch,
    sequence_sort::{PairBatch as EnginePairBatch, PairedSequenceSorter, SpillOptions},
    EngineError,
};
use napi::{
    bindgen_prelude::{Buffer, Either, FromNapiValue, Object},
    Env, Error, JsDeferred,
};
use napi_derive::napi;
use std::{
    cell::RefCell,
    collections::HashMap,
    mem::DropGuard,
    rc::Rc,
    sync::{mpsc, Arc, Condvar, Mutex, MutexGuard, PoisonError, Weak},
    thread,
};

use crate::{fastq::FastqBatch, interop::engine_error};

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

#[derive(Default)]
struct EnvironmentWorkers {
    active: RefCell<Vec<Weak<Worker>>>,
}

impl EnvironmentWorkers {
    fn for_env(env: Env) -> napi::Result<Rc<Self>> {
        let key = env.raw().addr();
        WORKERS.with(|workers| {
            if let Some(active) = workers.borrow().get(&key) {
                return Ok(Rc::clone(active));
            }

            let active = Rc::new(Self::default());
            env.add_env_cleanup_hook(Rc::clone(&active), move |active| {
                let _ = WORKERS.try_with(|workers| workers.borrow_mut().remove(&key));
                active.drain();
            })?;

            workers.borrow_mut().insert(key, Rc::clone(&active));
            Ok(active)
        })
    }

    fn track(&self, worker: &Arc<Worker>) {
        let mut active = self.active.borrow_mut();
        active.retain(|worker| worker.upgrade().is_some_and(|worker| !worker.is_stopped()));

        active.push(Arc::downgrade(worker));
    }

    fn drain(&self) {
        let workers: Vec<_> = self
            .active
            .borrow_mut()
            .drain(..)
            .filter_map(|worker| worker.upgrade())
            .collect();
        for worker in &workers {
            worker.terminate_for_environment();
        }

        for worker in workers {
            worker.wait_stopped();
        }
    }
}

thread_local! { static WORKERS: RefCell<HashMap<usize, Rc<EnvironmentWorkers>>> = RefCell::default(); }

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
    fn lock_state(&self) -> MutexGuard<'_, WorkerState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn is_stopped(&self) -> bool {
        self.lock_state().stopped
    }

    fn wait_stopped(&self) {
        let mut state = self.lock_state();
        while !state.stopped {
            state = self
                .changed
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn reserve(&self) -> napi::Result<()> {
        let mut state = self.lock_state();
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
        let mut state = self.lock_state();
        state.request = RequestState::AwaitingReply;
        if state.closing {
            Completion::Close(state.close_reply.take())
        } else {
            Completion::Open
        }
    }

    fn release_busy(&self) {
        self.lock_state().request = RequestState::Idle;
    }

    fn send_close(&self, reply: Option<Reply>) {
        let Err(error) = self.sender.try_send(Command::Close(reply)) else {
            return;
        };
        let Command::Close(Some(reply)) = unsent(error) else {
            return;
        };
        reply.reject(Error::from_reason("paired sorter is closed"));
    }

    fn cancel_reservation(&self) {
        let completion = self.complete_operation();
        self.release_busy();

        let Completion::Close(reply) = completion else {
            return;
        };
        self.send_close(reply);
    }

    fn close<'a>(&self, env: &'a Env) -> napi::Result<Object<'a>> {
        {
            let state = self.lock_state();
            if state.closing || state.stopped {
                return Err(Error::from_reason("paired sorter is closed"));
            }
        }

        let (reply, promise) = env.create_deferred::<Response, Resolver>()?;
        let mut state = self.lock_state();
        if state.closing || state.stopped {
            drop(state);
            reply.reject(Error::from_reason("paired sorter is closed"));
            return Ok(promise);
        }

        state.closing = true;
        if state.request == RequestState::Running {
            state.close_reply = Some(reply);
            return Ok(promise);
        }

        drop(state);
        self.send_close(Some(reply));
        Ok(promise)
    }

    fn request_shutdown(&self) {
        let mut state = self.lock_state();
        if state.closing || state.stopped {
            return;
        }
        state.closing = true;
        if state.request != RequestState::Running {
            let _ = self.sender.try_send(Command::Close(None));
        }
    }

    fn terminate_for_environment(&self) {
        let mut state = self.lock_state();
        if state.stopped {
            return;
        }
        state.closing = true;
        // A JS getter can initiate environment teardown while a reservation has
        // not yet reached the worker. Wake it even in that case.
        let _ = self.sender.try_send(Command::Close(None));
    }

    fn spawn(env: Env, plan: SortPlan) -> napi::Result<Arc<Self>> {
        let registry = EnvironmentWorkers::for_env(env)?;
        let (sender, receiver) = mpsc::sync_channel(1);
        let worker = Arc::new(Self {
            sender,
            state: Mutex::new(WorkerState::default()),
            changed: Condvar::new(),
        });

        let backing = Arc::clone(&worker);
        thread::Builder::new()
            .name("genotype-pair-sort".into())
            .spawn(move || run_worker(backing, plan, receiver))
            .map_err(|error| Error::from_reason(error.to_string()))?;

        registry.track(&worker);
        Ok(worker)
    }

    fn submit<'a, F>(
        self: &Arc<Self>,
        env: &'a Env,
        prepare: impl FnOnce() -> napi::Result<F>,
    ) -> napi::Result<Object<'a>>
    where
        F: FnOnce(Reply) -> Command,
    {
        self.reserve()?;
        let reservation = DropGuard::new(self, |worker| worker.cancel_reservation());

        let make = prepare()?;
        let (mut reply, promise) = env.create_deferred::<Response, Resolver>()?;
        let worker = Arc::clone(self);
        reply.set_finalize_callback(Some(Box::new(move |_| worker.release_busy())));

        if let Err(error) = self.sender.try_send(make(reply)) {
            self.request_shutdown();
            match unsent(error) {
                Command::Push(_, reply) | Command::Finish(reply) | Command::Read(_, reply) => {
                    reply.reject(Error::from_reason("paired sorter is closed"));
                }
                Command::Close(_) => unreachable!(),
            }
            return Ok(promise);
        }

        DropGuard::dismiss(reservation);
        Ok(promise)
    }
}

enum SortPlan {
    Memory {
        descending: bool,
    },
    External {
        descending: bool,
        spill: SpillOptions,
    },
}

impl SortPlan {
    fn new(
        descending: bool,
        memory: bool,
        budget: Option<u32>,
        temp_dir: Option<String>,
        spill_compression: Option<String>,
    ) -> Result<Self, EngineError> {
        if memory && (budget.is_some() || temp_dir.is_some() || spill_compression.is_some()) {
            return Err(EngineError::InvalidArgument(
                "memory sorting does not accept spill settings".into(),
            ));
        }

        Ok(if memory {
            Self::Memory { descending }
        } else {
            Self::External {
                descending,
                spill: SpillOptions::parse(budget, temp_dir, spill_compression)?,
            }
        })
    }

    fn into_sorter(self) -> PairedSequenceSorter {
        match self {
            Self::Memory { descending } => PairedSequenceSorter::memory(descending),
            Self::External { descending, spill } => {
                PairedSequenceSorter::external(descending, spill)
            }
        }
    }
}

fn run_worker(worker: Arc<Worker>, plan: SortPlan, input: mpsc::Receiver<Command>) {
    let stopped = DropGuard::new(worker, |worker| {
        worker.lock_state().stopped = true;
        worker.changed.notify_all();
    });

    let receiver = input;
    let mut sorter = plan.into_sorter();
    let mut failed = false;

    while let Ok(command) = receiver.recv() {
        if !process_command(&mut sorter, &mut failed, &stopped, command) {
            break;
        }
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
        spill_compression: Option<String>,
    ) -> napi::Result<Self> {
        let plan = SortPlan::new(
            descending,
            memory,
            memory_budget,
            temp_dir,
            spill_compression,
        )
        .map_err(|error| engine_error(env, error))?;
        Ok(Self {
            worker: Worker::spawn(env, plan)?,
        })
    }

    /// Rejects overlapping push, finish and read calls before inspecting batch fields.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn push_batch<'a>(
        &self,
        env: &'a Env,
        #[napi(ts_arg_type = "PairBatch")] batch: Object<'a>,
    ) -> napi::Result<Object<'a>> {
        self.worker.submit(env, || {
            let batch = parse_pair_batch(&batch)?;
            Ok(move |reply| Command::Push(Box::new(batch), reply))
        })
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn finish_input<'a>(&self, env: &'a Env) -> napi::Result<Object<'a>> {
        self.worker.submit(env, || Ok(Command::Finish))
    }

    #[napi(ts_return_type = "Promise<PairBatch | null>")]
    pub fn read_batch<'a>(&self, env: &'a Env, limit: u32) -> napi::Result<Object<'a>> {
        self.worker
            .submit(env, || Ok(|reply| Command::Read(limit, reply)))
    }

    /// Close is accepted during a request and resolves after its resources are released.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn close<'a>(&self, env: &'a Env) -> napi::Result<Object<'a>> {
        self.worker.close(env)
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
    reply.resolve(Box::new(move |_| match result {
        Ok(OperationOutput::Ack) => Ok(Either::A(())),
        Ok(OperationOutput::Batch(batch)) => Ok(Either::B(batch.map(|item| (*item).into()))),
        Err(error) => Err(Error::from_reason(error)),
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
