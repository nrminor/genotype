//! Pull interface to Spillover's borrowed in-memory output.

use std::{
    cell::RefCell,
    convert::Infallible,
    future::{poll_fn, Future},
    pin::Pin,
    rc::Rc,
    task::{Context, Poll, Waker},
};

use spillover::sorter::{BufferError, ChunkBuffer, StageInput};
use spillover_bio::{InMemoryBuilder, SeqRecordArena, SeqRecordView};

use super::{
    output_fields, packed, score::ScoreOrder, sort_error, AdjacentRecords, DedupBy, NameMode,
    RawOrder, SortBy, SortFormat, SortInput, SortOutputBatch,
};
use crate::{fastq::FastqBatch, EngineError};

const OUTPUT_RECORDS: u32 = 8192;

enum Command {
    Push(FastqBatch),
    Finish,
    Read(u32),
}

#[derive(Default)]
struct Exchange {
    command: Option<Command>,
    output: Option<FastqBatch>,
}

enum Phase {
    Input,
    Output,
    Eof,
    Failed,
    Closed,
}

type Traversal = Pin<Box<dyn Future<Output = Result<Option<FastqBatch>, EngineError>>>>;

/// One memory sort, synchronously advanced by each batch call.
///
/// The pinned future keeps the arena and its borrowed output together between
/// calls. It has no executor or background work; only the next call drives it.
pub struct MemorySequenceSorter {
    traversal: Option<Traversal>,
    exchange: Rc<RefCell<Exchange>>,
    phase: Phase,
}

impl MemorySequenceSorter {
    /// Create an accepting in-memory sorter with a format and order.
    ///
    /// # Errors
    /// The selected order requires fields the format does not carry.
    pub fn new(
        format: SortFormat,
        by: SortBy,
        descending: bool,
        dedup: Option<DedupBy>,
    ) -> Result<Self, EngineError> {
        by.validate_format(format)?;
        let exchange = Rc::new(RefCell::new(Exchange::default()));
        let traversal = MemorySortTraversal {
            exchange: Rc::clone(&exchange),
        };
        let traversal = Box::pin(traversal.run(format, by, descending, dedup));
        Ok(Self {
            traversal: Some(traversal),
            exchange,
            phase: Phase::Input,
        })
    }

    /// Admit a packed FASTQ batch.
    ///
    /// # Errors
    /// Invalid fields, arena allocation failure, or input is no longer open.
    pub fn push_batch(&mut self, batch: FastqBatch) -> Result<(), EngineError> {
        if !matches!(self.phase, Phase::Input) {
            return Err(self.transition_error());
        }
        self.advance(Command::Push(batch)).map(|_| ())
    }

    /// Sort the accepted records and begin output.
    ///
    /// # Errors
    /// Input is no longer open.
    pub fn finish_input(&mut self) -> Result<(), EngineError> {
        if !matches!(self.phase, Phase::Input) {
            return Err(self.transition_error());
        }
        self.advance(Command::Finish)?;
        self.phase = Phase::Output;
        Ok(())
    }

    /// Pull an owned batch, or return EOF once the arena has been released.
    ///
    /// # Errors
    /// Invalid limit, an unrepresentable output field, or output is not open.
    pub fn read_batch(&mut self, max_records: u32) -> Result<Option<FastqBatch>, EngineError> {
        if max_records == 0 {
            return Err(invalid("read limit must be positive"));
        }
        match self.phase {
            Phase::Output => self.advance(Command::Read(max_records.min(OUTPUT_RECORDS))),
            Phase::Eof => Ok(None),
            _ => Err(self.transition_error()),
        }
    }

    /// Release the arena and any unread output.
    pub fn close(&mut self) {
        self.traversal = None;
        self.phase = Phase::Closed;
    }

    fn advance(&mut self, command: Command) -> Result<Option<FastqBatch>, EngineError> {
        let Some(traversal) = self.traversal.as_mut() else {
            return Err(self.transition_error());
        };
        self.exchange.borrow_mut().command = Some(command);
        match traversal
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Pending => Ok(self.exchange.borrow_mut().output.take()),
            Poll::Ready(result) => {
                self.traversal = None;
                self.phase = if result.is_ok() {
                    Phase::Eof
                } else {
                    Phase::Failed
                };
                result
            }
        }
    }

    fn transition_error(&self) -> EngineError {
        invalid(match self.phase {
            Phase::Closed => "sorter is closed",
            Phase::Failed => "sorter previously failed",
            _ => "invalid sort lifecycle transition",
        })
    }
}

// Own the continuation side of the exchange. The handle polls it once per call.
struct MemorySortTraversal {
    exchange: Rc<RefCell<Exchange>>,
}

impl MemorySortTraversal {
    async fn receive(&self) -> Command {
        poll_fn(|_| match self.exchange.borrow_mut().command.take() {
            Some(command) => Poll::Ready(command),
            None => Poll::Pending,
        })
        .await
    }

    async fn run(
        self,
        format: SortFormat,
        by: SortBy,
        descending: bool,
        dedup: Option<DedupBy>,
    ) -> Result<Option<FastqBatch>, EngineError> {
        let mut arena = SeqRecordArena::new();
        {
            let mut input = SortInput::new(format, NameMode::Raw);
            loop {
                match self.receive().await {
                    Command::Push(batch) => {
                        input.push_batch(&batch, |row| {
                            arena
                                .insert(&row, |_, _| Ok::<(), BufferError>(()))
                                .map_err(sort_error)
                        })?;
                    }
                    Command::Finish => break,
                    Command::Read(_) => return Err(invalid("input has not finished")),
                }
            }
        }
        let records = (&mut arena).items();
        match by {
            SortBy::Raw(by) => {
                let output = InMemoryBuilder::new()
                    .sort_by(RawOrder {
                        by,
                        descending,
                        names: NameMode::Raw,
                    })
                    .build_from(records)
                    .finish()
                    .map(infallible);
                self.drain(output, dedup).await
            }
            SortBy::Scored(by) => {
                let order = ScoreOrder { descending, by };
                let scored = records
                    .into_iter()
                    .map(|row| (order.score(&row), row))
                    .collect();
                let output = spillover::InMemoryBuilder::new()
                    .sort_by(order)
                    .build_from(scored)
                    .finish()
                    .map(|row| infallible(row).1);
                self.drain(output, dedup).await
            }
            SortBy::Illumina => {
                self.drain(packed::sort::<38>(records, descending), dedup)
                    .await
            }
            SortBy::PairedEnd => {
                self.drain(packed::sort::<64>(records, descending), dedup)
                    .await
            }
            SortBy::LongRead => {
                self.drain(packed::sort::<128>(records, descending), dedup)
                    .await
            }
        }
    }

    async fn drain<'a>(
        &self,
        records: impl Iterator<Item = SeqRecordView<'a>>,
        dedup: Option<DedupBy>,
    ) -> Result<Option<FastqBatch>, EngineError> {
        let mut dedup = dedup.map(AdjacentRecords::new);
        let mut records = records.peekable();

        loop {
            let Command::Read(limit) = self.receive().await else {
                return Err(invalid("input has already finished"));
            };
            let mut batch = SortOutputBatch::default();
            while let Some(row) = records.peek() {
                let fields = output_fields(row, NameMode::Raw)?;
                let row_bytes = SortOutputBatch::row_bytes(fields).unwrap_or(usize::MAX);
                if batch.needs_rollover(row_bytes) {
                    break;
                }
                let accepted = dedup.as_mut().is_none_or(|filter| filter.accept(fields));
                if accepted {
                    batch.push(fields, row_bytes)?;
                }
                records.next();
                if batch.is_full(limit) {
                    break;
                }
            }
            if records.peek().is_none() {
                return Ok(batch.into_batch());
            }
            self.exchange.borrow_mut().output = batch.into_batch();
        }
    }
}

fn infallible<T>(result: Result<T, Infallible>) -> T {
    match result {
        Ok(row) => row,
        Err(never) => match never {},
    }
}

fn invalid(message: &str) -> EngineError {
    EngineError::InvalidArgument(format!("sequence sort: {message}"))
}
