//! Select the `DryIce` run codecs once, keeping the batch worker codec-agnostic.

use std::path::PathBuf;

use dryice::{NameCodec, QualityCodec, SequenceCodec};
use spillover::{merge::MergeConfig, SortedItemsError};
use spillover_bio::{
    codec::RunCompatibleWith, sort::CompatibleWith, Builder, DryIceCodec, SeqRecord, SeqRecordView,
};

use super::{
    output_fields,
    packed::PackedOrder,
    score::{ScoreOrder, StoredScoreOrder},
    sort_error, visit_input, AdjacentRecords, DedupBy, NameMode, RawOrder, RawSortBy, ScoreBy,
    SeqRecordArena, SortBy, SortFormat,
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
    pub dedup: Option<DedupBy>,
    pub codecs: RunCodecs,
}

type Visit<'a> = &'a mut dyn FnMut([&[u8]; 4]) -> Result<(), EngineError>;
type Ready<'a> = &'a mut dyn FnMut() -> Result<(), EngineError>;

enum Request<'row> {
    Push(SeqRecordView<'row>),
    Finish(Ready<'row>, Visit<'row>),
}

type SortRun<'arena> = Box<dyn for<'row> FnMut(Request<'row>) -> Result<(), EngineError> + 'arena>;

/// An external sorter holding one arena loan for input and spilling.
pub struct FastqSequenceSorter<'arena> {
    run: SortRun<'arena>,
    header: Vec<u8>,
    names: NameMode,
    dedup: Option<AdjacentRecords>,
}

impl<'arena> FastqSequenceSorter<'arena> {
    /// Create a run sorter in caller-owned storage.
    pub fn new(options: FastqSequenceSortOptions, arena: &'arena mut SeqRecordArena) -> Self {
        let names = options.codecs.names;
        let dedup = options.dedup.map(AdjacentRecords::new);
        let run = match options.codecs.sequence {
            SequenceEncoding::Raw => with_quality(DryIceCodec::new(), options, arena),
            SequenceEncoding::TwoBitExact => {
                with_quality(DryIceCodec::new().two_bit_exact(), options, arena)
            }
            SequenceEncoding::TwoBitLossyN => {
                with_quality(DryIceCodec::new().two_bit_lossy_n(), options, arena)
            }
        };
        Self {
            run,
            header: Vec::new(),
            names,
            dedup,
        }
    }

    /// Validate the batch, then admit borrowed views.
    ///
    /// # Errors
    /// Invalid offsets, fields, or a spill failure.
    pub fn push_batch(&mut self, batch: &FastqBatch) -> Result<(), EngineError> {
        visit_input(
            batch,
            SortFormat::Fastq,
            self.names,
            &mut self.header,
            |row| (self.run)(Request::Push(row)),
        )
    }

    /// Finish ingestion, then visit decoded borrowed fields in output order.
    /// Check cancellation before processing each decoded row, including duplicates.
    ///
    /// # Errors
    /// Finalization, run decoding, or an error returned by a callback.
    pub fn finish_input(
        mut self,
        mut ready: impl FnMut() -> Result<(), EngineError>,
        check_open: impl Fn() -> Result<(), EngineError>,
        mut visit: impl FnMut([&[u8]; 4]) -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        (self.run)(Request::Finish(&mut ready, &mut |fields| {
            check_open()?;
            if self
                .dedup
                .as_mut()
                .is_none_or(|filter| filter.accept(fields))
            {
                visit(fields)?;
            }
            Ok(())
        }))
    }
}

fn with_quality<S>(
    codec: DryIceCodec<S>,
    options: FastqSequenceSortOptions,
    arena: &mut SeqRecordArena,
) -> SortRun<'_>
where
    S: SequenceCodec + Copy + 'static,
    S: RunCompatibleWith<dryice::RawQualityCodec, dryice::RawNameCodec>
        + RunCompatibleWith<dryice::RawQualityCodec, dryice::SplitNameCodec>
        + RunCompatibleWith<dryice::RawQualityCodec, dryice::OmittedNameCodec>
        + RunCompatibleWith<dryice::BinnedQualityCodec, dryice::RawNameCodec>
        + RunCompatibleWith<dryice::BinnedQualityCodec, dryice::SplitNameCodec>
        + RunCompatibleWith<dryice::BinnedQualityCodec, dryice::OmittedNameCodec>,
{
    if options.codecs.binned_quality {
        with_names(codec.binned_quality(), options, arena)
    } else {
        with_names(codec, options, arena)
    }
}

fn with_names<S, Q>(
    codec: DryIceCodec<S, Q>,
    options: FastqSequenceSortOptions,
    arena: &mut SeqRecordArena,
) -> SortRun<'_>
where
    Q: QualityCodec + Copy + 'static,
    S: SequenceCodec
        + Copy
        + 'static
        + RunCompatibleWith<Q, dryice::RawNameCodec>
        + RunCompatibleWith<Q, dryice::SplitNameCodec>
        + RunCompatibleWith<Q, dryice::OmittedNameCodec>,
{
    match options.codecs.names {
        NameMode::Raw => build(codec, options, arena),
        NameMode::Split => build(codec.split_names(), options, arena),
        NameMode::Omitted => build(codec.omit_names(), options, arena),
    }
}

fn build<S, Q, N>(
    codec: DryIceCodec<S, Q, N>,
    options: FastqSequenceSortOptions,
    arena: &mut SeqRecordArena,
) -> SortRun<'_>
where
    S: RunCompatibleWith<Q, N> + Copy + 'static,
    Q: QualityCodec + Copy + 'static,
    N: NameCodec + Copy + 'static,
{
    let mut merge = MergeConfig::default();
    merge.temp_dir = options.temp_dir;
    let names = options.codecs.names;
    let descending = options.descending;
    let builder = Builder::new()
        .measured_budget(options.memory_budget)
        .merge_config(merge)
        .arena(arena);

    // Each branch is a concrete upstream sorter. Only the chosen operation is allocated.
    macro_rules! run {
        ($sorter:expr) => {{
            let mut sorter = Some($sorter);
            Box::new(move |request: Request<'_>| match request {
                Request::Push(row) => sorter
                    .as_mut()
                    .ok_or_else(finished)?
                    .push(&row)
                    .map_err(sort_error),
                Request::Finish(ready, visit) => {
                    let output = sorter
                        .take()
                        .ok_or_else(finished)?
                        .finish()
                        .map_err(sort_error)?;
                    ready()?;
                    output
                        .items()
                        .try_for_each(|row| visit(output_fields(row, names)?))
                        .map_err(|error| match error {
                            SortedItemsError::Source(error) => sort_error(error),
                            SortedItemsError::Sink(error) => error,
                        })
                }
            })
        }};
    }
    match options.by {
        SortBy::Raw(by) => run!(builder
            .sort_by_unkeyed(RawOrder {
                by,
                descending,
                names
            })
            .codec(codec)
            .build()),
        SortBy::Scored(by) => run!(builder
            .sort_by(StoredScoreOrder(ScoreOrder { descending, by }))
            .codec(codec)
            .build()),
        SortBy::Illumina => run!(builder
            .sort_by(PackedOrder::<38> { descending })
            .codec(codec)
            .build()),
        SortBy::PairedEnd => run!(builder
            .sort_by(PackedOrder::<64> { descending })
            .codec(codec)
            .build()),
        SortBy::LongRead => run!(builder
            .sort_by(PackedOrder::<128> { descending })
            .codec(codec)
            .build()),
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

fn finished() -> EngineError {
    invalid("sequence sorter has already finished")
}
