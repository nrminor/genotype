//! Select the `DryIce` run codecs once, keeping the batch worker codec-agnostic.

use std::io::Read;

use dryice::{BinnedQualityCodec, NameCodec, OmittedQualityCodec, RawQualityCodec, SequenceCodec};
use spillover::{merge::MergeConfig, sorter::VisitSortedItems, Sorted, SortedItemsError};
use spillover_bio::{
    codec::DecodedRecord,
    sort::{AdmissionError, CompatibleWith, ILLUMINA_ORDER, LONG_READ_ORDER, PAIRED_END_ORDER},
    Builder, DryIceCodec, QualityPart, SeqRecordArena, ValidationError,
};

use super::{
    output_fields,
    packed::PackedOrder,
    score::{ScoreOrder, StoredScoreOrder},
    sort_error, NameMode, RawOrder, RawSortBy, ScoreBy, SortBy, SortFormat, SortInput,
    SortOutputBatch, SortRecord, SpillOptions,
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
            SortBy::Raw(RawSortBy::Id) if names.is_omitted() => {
                return Err(invalid("ID sorting requires a raw or split name codec"));
            }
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

/// Exchange batches with a native sort worker. The sorter borrows each batch
/// only during admission and each decoded row only during delivery.
pub trait ExternalSortBatches {
    /// # Errors
    /// Stop if the input source or the batch consumer fails.
    fn feed(
        &mut self,
        push: &mut dyn FnMut(&FastqBatch) -> Result<(), EngineError>,
    ) -> Result<(), EngineError>;

    /// The final spill succeeded and the merge is ready, even for empty input.
    ///
    /// # Errors
    /// The caller has cancelled the sort.
    fn ready(&mut self) -> Result<(), EngineError>;

    /// # Errors
    /// The destination cannot accept the next decoded row.
    fn emit(&mut self, fields: [&[u8]; 4]) -> Result<(), EngineError>;
}

// Checked FASTA and unchecked FASTQ expose push and finish as
// inherent methods on different types, not through a shared trait.
macro_rules! run_sort {
    ($ordered:ident, $opts:ident, $batches:ident, $arena:ident, $codec:ident, $fasta:ident) => {
        match $opts.format {
            SortFormat::Fasta => {
                run_sort!(@run $ordered, $fasta, fasta_error, $opts, $batches, $arena)
            }
            SortFormat::Fastq if $opts.codecs.binned_quality => {
                let binned = $codec.binned_quality();
                run_sort!(@run $ordered, binned, sort_error, $opts, $batches, $arena)
            }
            SortFormat::Fastq => {
                run_sort!(@run $ordered, $codec, sort_error, $opts, $batches, $arena)
            }
        }
    };
    (@run $ordered:ident, $fields:ident, $error:ident, $opts:ident, $batches:ident, $arena:ident) => {{
        let names = $opts.codecs.names;
        let mut input = SortInput::new($opts.format, names);
        let codec = $fields.compression($opts.spill.compression);
        let mut sorter = $ordered.codec(codec).build();
        $batches.feed(&mut |batch| {
            input.push_batch(batch, |row| sorter.push(&row).map_err($error))
        })?;
        let output = sorter.finish().map_err(sort_error)?;
        drop((input, $arena));
        visit(output, names, $batches)
    }};
}

impl ExternalSortOptions {
    /// Run one sort on the calling thread. No sorter survives this call.
    ///
    /// # Errors
    /// Invalid input, a spill or merge failure, or an interrupted batch exchange.
    pub fn run(self, batches: &mut impl ExternalSortBatches) -> Result<(), EngineError> {
        let codec = DryIceCodec::new();
        match self.codecs.sequence {
            SequenceEncoding::Raw => self.select_names(codec, batches),
            SequenceEncoding::TwoBitExact => self.select_names(codec.two_bit_exact(), batches),
            SequenceEncoding::TwoBitLossyN => self.select_names(codec.two_bit_lossy_n(), batches),
        }
    }

    fn select_names<S: SequenceCodec>(
        self,
        codec: DryIceCodec<S>,
        batches: &mut impl ExternalSortBatches,
    ) -> Result<(), EngineError> {
        match self.codecs.names {
            NameMode::Raw => self.sort(codec, batches),
            NameMode::Split => self.sort(codec.split_names(), batches),
            NameMode::Omitted => self.sort(codec.omit_names(), batches),
        }
    }

    fn sort<S: SequenceCodec, N: NameCodec>(
        self,
        codec: DryIceCodec<S, RawQualityCodec, N>,
        batches: &mut impl ExternalSortBatches,
    ) -> Result<(), EngineError> {
        let mut merge = MergeConfig::default();
        merge.temp_dir = self.spill.temp_dir;
        // An empty arena keeps the same initial capacity for measured spill budgets.
        let mut arena = SeqRecordArena::new();
        let builder = Builder::new()
            .measured_budget(self.spill.memory_budget)
            .merge_config(merge)
            .arena(&mut arena);

        // fasta() starts from the default codec. Reapply the selected fields
        // and target bytes rather than a fixed count of potentially long records.
        let fasta = DryIceCodec::new()
            .fasta()
            .with_block_bytes(SortOutputBatch::TARGET_BYTES)
            .sequence_codec::<S>()
            .name_codec::<N>();
        let names = self.codecs.names;
        let descending = self.descending;

        match self.by {
            SortBy::Raw(by) => {
                let ordered = builder.sort_by_unkeyed(RawOrder {
                    by,
                    descending,
                    names,
                });
                run_sort!(ordered, self, batches, arena, codec, fasta)
            }
            SortBy::Scored(by) => {
                let ordered = builder.sort_by(StoredScoreOrder(ScoreOrder { descending, by }));
                run_sort!(ordered, self, batches, arena, codec, fasta)
            }
            SortBy::Illumina => {
                let ordered = builder.sort_by(PackedOrder::new(ILLUMINA_ORDER, descending));
                run_sort!(ordered, self, batches, arena, codec, fasta)
            }
            SortBy::PairedEnd => {
                let ordered = builder.sort_by(PackedOrder::new(PAIRED_END_ORDER, descending));
                run_sort!(ordered, self, batches, arena, codec, fasta)
            }
            SortBy::LongRead => {
                let ordered = builder.sort_by(PackedOrder::new(LONG_READ_ORDER, descending));
                run_sort!(ordered, self, batches, arena, codec, fasta)
            }
        }
    }
}

fn visit<S>(
    output: Sorted<S>,
    names: NameMode,
    batches: &mut impl ExternalSortBatches,
) -> Result<(), EngineError>
where
    S: VisitSortedItems,
    S::Record: SortRecord,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    batches.ready()?;
    output
        .items()
        .try_for_each(|row| batches.emit(output_fields(row, names)?))
        .map_err(|error| match error {
            SortedItemsError::Source(error) => sort_error(error),
            SortedItemsError::Sink(error) => error,
        })
}

fn fasta_error(error: AdmissionError<ValidationError>) -> EngineError {
    match error {
        AdmissionError::Validation(reason) => invalid(format!("FASTA sort: {reason}")),
        AdmissionError::Core(cause) => sort_error(cause),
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
