//! Select the `DryIce` run codecs once, keeping the batch worker codec-agnostic.

use std::path::PathBuf;

use dryice::{NameCodec, QualityCodec, SequenceCodec};
use spillover::{merge::MergeConfig, sorter::VisitSortedItems, Sorted, SortedItemsError};
use spillover_bio::{
    codec::RunCompatibleWith, sort::CompatibleWith, Builder, DryIceCodec, SeqRecord, SeqRecordView,
};

use super::{
    output_fields,
    packed::PackedOrder,
    score::{ScoreOrder, StoredScoreOrder},
    sort_error, NameMode, RawOrder, RawSortBy, ScoreBy, SeqRecordArena, SortBy, SortFormat,
    SortInput,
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

/// Options for native external FASTQ sorting.
#[derive(Debug)]
pub struct FastqSequenceSortOptions {
    pub descending: bool,
    pub by: SortBy,
    pub memory_budget: usize,
    pub temp_dir: Option<PathBuf>,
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
    S::Record: spillover_bio::SeqRecordParts,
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
    ($sorter:expr) => {
        Box::new(ConcreteRun::new(
            $sorter,
            |sorter, row| sorter.push(&row).map_err(sort_error),
            |sorter| sorter.finish().map_err(sort_error),
        ))
    };
}

/// An external sorter holding one arena loan for input and spilling.
pub struct FastqSequenceSorter<'arena> {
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

impl<'arena> FastqSequenceSorter<'arena> {
    /// Create a run sorter in caller-owned storage.
    pub fn new(options: FastqSequenceSortOptions, arena: &'arena mut SeqRecordArena) -> Self {
        let input = SortInput::new(SortFormat::Fastq, options.codecs.names);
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

impl FastqSequenceSortOptions {
    fn build(self, arena: &mut SeqRecordArena) -> Box<dyn RunInput + '_> {
        match self.codecs.sequence {
            SequenceEncoding::Raw => self.select_quality(DryIceCodec::new(), arena),
            SequenceEncoding::TwoBitExact => {
                self.select_quality(DryIceCodec::new().two_bit_exact(), arena)
            }
            SequenceEncoding::TwoBitLossyN => {
                self.select_quality(DryIceCodec::new().two_bit_lossy_n(), arena)
            }
        }
    }

    fn select_quality<S>(
        self,
        codec: DryIceCodec<S>,
        arena: &mut SeqRecordArena,
    ) -> Box<dyn RunInput + '_>
    where
        S: SequenceCodec + Copy + 'static,
        S: RunCompatibleWith<dryice::RawQualityCodec, dryice::RawNameCodec>
            + RunCompatibleWith<dryice::RawQualityCodec, dryice::SplitNameCodec>
            + RunCompatibleWith<dryice::RawQualityCodec, dryice::OmittedNameCodec>
            + RunCompatibleWith<dryice::BinnedQualityCodec, dryice::RawNameCodec>
            + RunCompatibleWith<dryice::BinnedQualityCodec, dryice::SplitNameCodec>
            + RunCompatibleWith<dryice::BinnedQualityCodec, dryice::OmittedNameCodec>,
    {
        if self.codecs.binned_quality {
            self.select_names(codec.binned_quality(), arena)
        } else {
            self.select_names(codec, arena)
        }
    }

    fn select_names<S, Q>(
        self,
        codec: DryIceCodec<S, Q>,
        arena: &mut SeqRecordArena,
    ) -> Box<dyn RunInput + '_>
    where
        Q: QualityCodec + Copy + 'static,
        S: SequenceCodec
            + Copy
            + 'static
            + RunCompatibleWith<Q, dryice::RawNameCodec>
            + RunCompatibleWith<Q, dryice::SplitNameCodec>
            + RunCompatibleWith<Q, dryice::OmittedNameCodec>,
    {
        match self.codecs.names {
            NameMode::Raw => self.build_run(codec, arena),
            NameMode::Split => self.build_run(codec.split_names(), arena),
            NameMode::Omitted => self.build_run(codec.omit_names(), arena),
        }
    }

    fn build_run<S, Q, N>(
        self,
        codec: DryIceCodec<S, Q, N>,
        arena: &mut SeqRecordArena,
    ) -> Box<dyn RunInput + '_>
    where
        S: RunCompatibleWith<Q, N> + Copy + 'static,
        Q: QualityCodec + Copy + 'static,
        N: NameCodec + Copy + 'static,
    {
        let mut merge = MergeConfig::default();
        merge.temp_dir = self.temp_dir;
        let names = self.codecs.names;
        let descending = self.descending;
        let builder = Builder::new()
            .measured_budget(self.memory_budget)
            .merge_config(merge)
            .arena(arena);

        match self.by {
            SortBy::Raw(by) => erase_run!(builder
                .sort_by_unkeyed(RawOrder {
                    by,
                    descending,
                    names
                })
                .codec(codec)
                .build()),
            SortBy::Scored(by) => erase_run!(builder
                .sort_by(StoredScoreOrder(ScoreOrder { descending, by }))
                .codec(codec)
                .build()),
            SortBy::Illumina => erase_run!(builder
                .sort_by(PackedOrder::<38> { descending })
                .codec(codec)
                .build()),
            SortBy::PairedEnd => erase_run!(builder
                .sort_by(PackedOrder::<64> { descending })
                .codec(codec)
                .build()),
            SortBy::LongRead => erase_run!(builder
                .sort_by(PackedOrder::<128> { descending })
                .codec(codec)
                .build()),
        }
    }
}

impl<
        S: SequenceCodec + Copy + 'static,
        Q: QualityCodec + Copy + 'static,
        N: NameCodec + Copy + 'static,
    > CompatibleWith<DryIceCodec<S, Q, N>> for RawOrder
{
    type Input = SeqRecord;
}

fn invalid(message: impl Into<String>) -> EngineError {
    EngineError::InvalidArgument(message.into())
}
