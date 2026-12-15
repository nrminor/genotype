//! Select the `DryIce` run codecs once, keeping the batch worker codec-agnostic.

use std::io::Read;

use dryice::{BinnedQualityCodec, NameCodec, OmittedQualityCodec, RawQualityCodec, SequenceCodec};
use spillover::{merge::MergeConfig, sorter::VisitSortedItems, Sorted, SortedItemsError};
use spillover_bio::{
    codec::DecodedRecord,
    sort::{AdmissionError, CompatibleWith},
    Builder, DryIceCodec, QualityPart, SeqRecordView, ValidationError,
};

use super::{
    output_fields,
    packed::PackedOrder,
    score::{ScoreOrder, StoredScoreOrder},
    sort_error, NameMode, RawOrder, RawSortBy, ScoreBy, SeqRecordArena, SortBy, SortFormat,
    SortInput, SortOutputBatch, SortRecord, SpillOptions,
};
use crate::{fastq::FastqBatch, EngineError};

#[derive(Clone, Copy, Debug, Default)]
enum SequenceEncoding {
    #[default]
    Raw,
    TwoBitExact,
    TwoBitLossyN,
}

/// The external run's sequence, quality, and name codecs.
#[derive(Clone, Copy, Debug, Default)]
pub struct RunCodecs {
    sequence: SequenceEncoding,
    binned_quality: bool,
    names: NameMode,
}

impl RunCodecs {
    /// Decode and validate the run codecs used by the selected order.
    ///
    /// # Errors
    /// An unsupported codec, or a combination that can change a compared field or score.
    pub fn parse(
        sequence: &str,
        quality: &str,
        name: &str,
        by: SortBy,
        encoding: &str,
    ) -> Result<Self, EngineError> {
        let sequence = match sequence {
            "raw" => SequenceEncoding::Raw,
            "two-bit-exact" => SequenceEncoding::TwoBitExact,
            "two-bit-lossy-n" => SequenceEncoding::TwoBitLossyN,
            _ => return Err(invalid(format!("unsupported sequence codec: {sequence}"))),
        };
        let binned_quality = match quality {
            "raw" => false,
            "binned" if encoding == "phred33" => true,
            "binned" => return Err(invalid("binned quality requires Phred+33")),
            _ => return Err(invalid(format!("unsupported quality codec: {quality}"))),
        };
        let names = match name {
            "raw" => NameMode::Raw,
            "split" => NameMode::Split,
            "omitted" => NameMode::Omitted,
            _ => return Err(invalid(format!("unsupported name codec: {name}"))),
        };
        match by {
            SortBy::Raw(RawSortBy::Sequence)
                if !matches!(sequence, SequenceEncoding::Raw) || binned_quality =>
            {
                return Err(invalid(
                    "exact sequence sorting requires raw sequence and raw quality codecs",
                ));
            }
            SortBy::Scored(ScoreBy::Gc) if matches!(sequence, SequenceEncoding::TwoBitLossyN) => {
                return Err(invalid("two-bit lossy-N is incompatible with GC sorting"));
            }
            SortBy::Scored(ScoreBy::Quality(_)) if binned_quality => {
                return Err(invalid("mean-quality sorting requires a raw quality codec"));
            }
            _ => {}
        }
        Ok(Self {
            sequence,
            binned_quality,
            names,
        })
    }
}

/// Options for native external FASTA or FASTQ sorting.
#[derive(Debug)]
pub struct ExternalSortOptions {
    pub format: SortFormat,
    pub descending: bool,
    pub by: SortBy,
    pub spill: SpillOptions,
    pub codecs: RunCodecs,
}

type Visit<'a> = &'a mut dyn FnMut([&[u8]; 4]) -> Result<(), EngineError>;

trait RunInput {
    fn push(&mut self, row: SeqRecordView<'_>) -> Result<(), EngineError>;
    fn finish(self: Box<Self>) -> Result<Box<dyn RunOutput>, EngineError>;
}

trait RunOutput {
    fn visit(self: Box<Self>, names: NameMode, visit: Visit<'_>) -> Result<(), EngineError>;
}

impl<S> RunOutput for Sorted<S>
where
    S: VisitSortedItems,
    S::Record: SortRecord,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    fn visit(self: Box<Self>, names: NameMode, visit: Visit<'_>) -> Result<(), EngineError> {
        self.items()
            .try_for_each(|row| visit(output_fields(row, names)?))
            .map_err(|error| match error {
                SortedItemsError::Source(error) => sort_error(error),
                SortedItemsError::Sink(error) => error,
            })
    }
}

struct ConcreteRun<S, P, F> {
    sorter: S,
    push: P,
    finish: F,
}

impl<S, P, F, O> RunInput for ConcreteRun<S, P, F>
where
    P: FnMut(&mut S, SeqRecordView<'_>) -> Result<(), EngineError>,
    F: FnOnce(S) -> Result<O, EngineError>,
    O: RunOutput + 'static,
{
    fn push(&mut self, row: SeqRecordView<'_>) -> Result<(), EngineError> {
        (self.push)(&mut self.sorter, row)
    }

    fn finish(self: Box<Self>) -> Result<Box<dyn RunOutput>, EngineError> {
        let output = (self.finish)(self.sorter)?;
        Ok(Box::new(output))
    }
}

impl<S, P, F, O> ConcreteRun<S, P, F>
where
    P: FnMut(&mut S, SeqRecordView<'_>) -> Result<(), EngineError>,
    F: FnOnce(S) -> Result<O, EngineError>,
{
    fn new(sorter: S, push: P, finish: F) -> Self {
        Self {
            sorter,
            push,
            finish,
        }
    }
}

/// Adapt a concrete keyed or unkeyed Spillover sorter to the two erased phases.
/// The prepared output owns its merge resources and must not borrow the arena.
macro_rules! erase_run {
    ($builder:expr, $push_error:ident) => {
        Box::new(ConcreteRun::new(
            $builder.build(),
            |sorter, row| sorter.push(&row).map_err($push_error),
            |sorter| sorter.finish().map_err(sort_error),
        ))
    };
}

fn fasta_error(error: AdmissionError<ValidationError>) -> EngineError {
    match error {
        AdmissionError::Validation(reason) => invalid(format!("FASTA sort: {reason}")),
        AdmissionError::Core(cause) => sort_error(cause),
    }
}

// FASTA and FASTQ have different admission APIs. Keep the selected codec
// concrete until the two run phases are erased.
macro_rules! select_order {
    ($builder:expr, $options:ident, $push_error:ident) => {{
        let builder = $builder;
        let descending = $options.descending;
        match $options.by {
            SortBy::Raw(by) => {
                let order = RawOrder {
                    by,
                    descending,
                    names: $options.codecs.names,
                };
                erase_run!(builder.sort_by_unkeyed(order), $push_error)
            }
            SortBy::Scored(by) => {
                let order = StoredScoreOrder(ScoreOrder { descending, by });
                erase_run!(builder.sort_by(order), $push_error)
            }
            SortBy::Illumina => erase_run!(
                builder.sort_by(PackedOrder::<38> { descending }),
                $push_error
            ),
            SortBy::PairedEnd => erase_run!(
                builder.sort_by(PackedOrder::<64> { descending }),
                $push_error
            ),
            SortBy::LongRead => erase_run!(
                builder.sort_by(PackedOrder::<128> { descending }),
                $push_error
            ),
        }
    }};
}

/// An external sorter holding one arena loan for input and spilling.
pub struct ExternalSequenceSorter<'arena> {
    runs: Box<dyn RunInput + 'arena>,
    input: SortInput,
}

/// Prepared external output. Owns the spill runs, not the input arena.
pub struct ExternalSortOutput {
    runs: Box<dyn RunOutput>,
    names: NameMode,
}

impl ExternalSortOutput {
    /// Visit every decoded row, consuming the prepared output.
    ///
    /// # Errors
    /// A run cannot be read or the visitor returns an error.
    pub fn visit(
        self,
        mut visit: impl FnMut([&[u8]; 4]) -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        self.runs.visit(self.names, &mut visit)
    }
}

impl<'arena> ExternalSequenceSorter<'arena> {
    /// Create a run sorter in caller-owned storage.
    pub fn new(options: ExternalSortOptions, arena: &'arena mut SeqRecordArena) -> Self {
        let input = SortInput::new(options.format, options.codecs.names);
        let runs = options.build(arena);
        Self { runs, input }
    }

    /// Validate the batch, then admit borrowed views.
    ///
    /// # Errors
    /// Invalid offsets, fields, or a spill failure.
    pub fn push_batch(&mut self, batch: &FastqBatch) -> Result<(), EngineError> {
        self.input.push_batch(batch, |row| self.runs.push(row))
    }

    /// Finish ingestion and prepare the merge without retaining the arena loan.
    ///
    /// # Errors
    /// The final spill or merge cannot be prepared.
    pub fn begin_output(self) -> Result<ExternalSortOutput, EngineError> {
        let names = self.input.into_name_mode();
        Ok(ExternalSortOutput {
            runs: self.runs.finish()?,
            names,
        })
    }
}

impl ExternalSortOptions {
    fn build(self, arena: &mut SeqRecordArena) -> Box<dyn RunInput + '_> {
        match self.codecs.sequence {
            SequenceEncoding::Raw => self.select_names::<dryice::RawAsciiCodec>(arena),
            SequenceEncoding::TwoBitExact => self.select_names::<dryice::TwoBitExactCodec>(arena),
            SequenceEncoding::TwoBitLossyN => self.select_names::<dryice::TwoBitLossyNCodec>(arena),
        }
    }

    fn select_names<S: SequenceCodec + 'static>(
        self,
        arena: &mut SeqRecordArena,
    ) -> Box<dyn RunInput + '_> {
        match self.codecs.names {
            NameMode::Raw => self.build_run::<S, dryice::RawNameCodec>(arena),
            NameMode::Split => self.build_run::<S, dryice::SplitNameCodec>(arena),
            NameMode::Omitted => self.build_run::<S, dryice::OmittedNameCodec>(arena),
        }
    }

    fn build_run<S: SequenceCodec + 'static, N: NameCodec + 'static>(
        self,
        arena: &mut SeqRecordArena,
    ) -> Box<dyn RunInput + '_> {
        let mut merge = MergeConfig::default();
        merge.temp_dir = self.spill.temp_dir;
        let builder = Builder::new()
            .measured_budget(self.spill.memory_budget)
            .merge_config(merge)
            .arena(arena);

        let codec = DryIceCodec::new().compression(self.spill.compression);
        if self.format == SortFormat::Fasta {
            // FASTA record sizes vary widely. Target one output batch of
            // bytes rather than 4096 potentially very long sequences.
            let fasta = codec
                .fasta()
                .with_block_bytes(SortOutputBatch::TARGET_BYTES)
                .sequence_codec::<S>()
                .name_codec::<N>();
            return select_order!(builder.codec(fasta), self, fasta_error);
        }

        let fastq = codec.sequence_codec::<S>().name_codec::<N>();
        if self.codecs.binned_quality {
            select_order!(builder.codec(fastq.binned_quality()), self, sort_error)
        } else {
            select_order!(builder.codec(fastq), self, sort_error)
        }
    }
}

impl<S, Q, N, T> CompatibleWith<DryIceCodec<S, Q, N, T>> for RawOrder {}

impl<R: Read, S: SequenceCodec, N: NameCodec, K> SortRecord
    for DecodedRecord<R, S, RawQualityCodec, N, K>
{
    fn quality_column(&self) -> &[u8] {
        self.quality()
    }
}

impl<R: Read, S: SequenceCodec, N: NameCodec, K> SortRecord
    for DecodedRecord<R, S, BinnedQualityCodec, N, K>
{
    fn quality_column(&self) -> &[u8] {
        self.quality()
    }
}

impl<R: Read, S: SequenceCodec, N: NameCodec, K> SortRecord
    for DecodedRecord<R, S, OmittedQualityCodec, N, K>
{
    fn quality_column(&self) -> &[u8] {
        &[]
    }
}

fn invalid(message: impl Into<String>) -> EngineError {
    EngineError::InvalidArgument(message.into())
}
