//! Pull interface to Spillover's borrowed in-memory output.

use std::{
    cell::RefCell,
    future::{poll_fn, Future},
    pin::Pin,
    rc::Rc,
    task::{Context, Poll, Waker},
};

use spillover_bio::{InMemoryBuilder, SeqRecordArena};

use super::{
    output_fields, sort_error, visit_input, AdjacentRecords, DedupBy, RawOrder, RawSortBy,
    SortFormat,
};
use crate::{fastq::FastqBatch, EngineError};

const OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const OUTPUT_RECORDS: u32 = 8192;
const ROW_OFFSETS_BYTES: usize = 4 * size_of::<u32>();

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
    /// Create an accepting exact sorter. Descending reverses sequence and quality order.
    #[must_use]
    pub fn new(
        format: SortFormat,
        by: RawSortBy,
        descending: bool,
        dedup: Option<DedupBy>,
    ) -> Self {
        let exchange = Rc::new(RefCell::new(Exchange::default()));
        let traversal = Box::pin(run(
            Rc::clone(&exchange),
            format,
            RawOrder { by, descending },
            dedup,
        ));
        Self {
            traversal: Some(traversal),
            exchange,
            phase: Phase::Input,
        }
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

async fn next_command(exchange: &RefCell<Exchange>) -> Command {
    poll_fn(|_| match exchange.borrow_mut().command.take() {
        Some(command) => Poll::Ready(command),
        None => Poll::Pending,
    })
    .await
}

async fn run(
    exchange: Rc<RefCell<Exchange>>,
    format: SortFormat,
    order: RawOrder,
    dedup: Option<DedupBy>,
) -> Result<Option<FastqBatch>, EngineError> {
    let mut arena = SeqRecordArena::new();
    let mut sorter = InMemoryBuilder::new()
        .sort_by(order)
        .arena(&mut arena)
        .build();
    let mut header = Vec::new();
    loop {
        match next_command(&exchange).await {
            Command::Push(batch) => {
                visit_input(&batch, format, &mut header, |row| {
                    sorter.push(&row).map_err(sort_error)
                })?;
            }
            Command::Finish => break,
            Command::Read(_) => return Err(invalid("input has not finished")),
        }
    }
    drop(header);
    let mut dedup = dedup.map(AdjacentRecords::new);
    let mut records = sorter
        .finish()
        .map(|result| match result {
            Ok(row) => row,
            Err(never) => match never {},
        })
        .peekable();

    loop {
        let Command::Read(limit) = next_command(&exchange).await else {
            return Err(invalid("input has already finished"));
        };
        let mut batch = empty_batch();
        let mut bytes = ROW_OFFSETS_BYTES;
        while let Some(row) = records.peek() {
            let fields = output_fields(row)?;
            let extra = fields.iter().fold(ROW_OFFSETS_BYTES, |size, field| {
                size.saturating_add(field.len())
            });
            if batch.count != 0 && bytes.saturating_add(extra) > OUTPUT_BYTES {
                break;
            }
            let accepted = dedup.as_mut().is_none_or(|filter| filter.accept(fields));
            if accepted {
                append(&mut batch, fields)?;
                bytes = bytes.saturating_add(extra);
            }
            records.next();
            if batch.count == limit || bytes >= OUTPUT_BYTES {
                break;
            }
        }
        if records.peek().is_none() {
            return Ok((batch.count != 0).then_some(batch));
        }
        exchange.borrow_mut().output = Some(batch);
    }
}

fn empty_batch() -> FastqBatch {
    FastqBatch {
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

fn append(batch: &mut FastqBatch, fields: [&[u8]; 4]) -> Result<(), EngineError> {
    let columns = [
        (&mut batch.name_data, &mut batch.name_offsets),
        (&mut batch.description_data, &mut batch.description_offsets),
        (&mut batch.sequence_data, &mut batch.sequence_offsets),
        (&mut batch.quality_data, &mut batch.quality_offsets),
    ];
    for ((data, offsets), field) in columns.into_iter().zip(fields) {
        let next = data
            .len()
            .checked_add(field.len())
            .and_then(|len| u32::try_from(len).ok())
            .ok_or_else(|| invalid("output exceeds u32 offsets"))?;
        data.extend_from_slice(field);
        offsets.push(next);
    }
    batch.count += 1;
    Ok(())
}

fn invalid(message: &str) -> EngineError {
    EngineError::InvalidArgument(format!("sequence sort: {message}"))
}
