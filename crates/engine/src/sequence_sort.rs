//! Arena-backed sorting and shared raw FASTQ field framing.

mod memory;

pub use memory::MemorySequenceSorter;

use std::cmp::Ordering;
#[cfg(feature = "native-sequence-sort")]
use std::path::PathBuf;

use spillover::compare::Compare;
use spillover::dedup::AdjacentDeduplicator;
#[cfg(feature = "native-sequence-sort")]
use spillover::{
    chunk::Sequential,
    dedup::NoDedup,
    merge::MergeConfig,
    sorter::{MeasuredArena, Sorter, Unkeyed},
    SortedItemsError,
};
pub use spillover_bio::SeqRecordArena;
use spillover_bio::{
    sort::{in_memory::InMemory, CompatibleWith, RecordDedup, UnkeyedSequenceOrder},
    SeqRecord, SeqRecordParts, SeqRecordView,
};
#[cfg(feature = "native-sequence-sort")]
use spillover_bio::{Builder, DryIceCodec};

use crate::{fastq::FastqBatch, validate_offsets, EngineError};

#[cfg(feature = "native-sequence-sort")]
type ExternalRawSorter<'a> = Sorter<
    (),
    RawOrder,
    DryIceCodec,
    (),
    NoDedup,
    Sequential,
    Unkeyed,
    MeasuredArena<'a, SeqRecordArena>,
>;

/// Options for native exact sorting.
#[cfg(feature = "native-sequence-sort")]
#[derive(Debug)]
pub struct FastqSequenceSortOptions {
    pub descending: bool,
    pub by: RawSortBy,
    pub memory_budget: usize,
    pub temp_dir: Option<PathBuf>,
    pub dedup: Option<DedupBy>,
}

/// Compare consecutive output records by only the selected fields.
#[derive(Debug, Clone, Copy)]
pub enum DedupBy {
    Id,
    Sequence,
    SequenceQuality,
}

/// The input format determines whether a record has a quality column.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortFormat {
    Fasta,
    Fastq,
}

/// Orders comparing original fields rather than packed or derived keys.
#[derive(Debug, Clone, Copy)]
pub enum RawSortBy {
    Sequence,
    Id,
}

impl RawSortBy {
    /// Decode the adapter's sort order.
    ///
    /// # Errors
    /// An unknown order was supplied.
    pub fn parse(value: &str) -> Result<Self, EngineError> {
        match value {
            "sequence" => Ok(Self::Sequence),
            "id" => Ok(Self::Id),
            _ => Err(EngineError::InvalidArgument(format!(
                "unknown raw sort order: {value}"
            ))),
        }
    }
}

struct RawOrder {
    by: RawSortBy,
    descending: bool,
}

impl<R: SeqRecordParts + ?Sized> Compare<R> for RawOrder {
    fn compare(&self, a: &R, b: &R) -> Ordering {
        let cmp = match self.by {
            RawSortBy::Sequence => UnkeyedSequenceOrder.compare(a, b),
            RawSortBy::Id => {
                let a = split_definition(a.name()).map(|fields| fields.0);
                let b = split_definition(b.name()).map(|fields| fields.0);
                a.cmp(&b)
            }
        };
        if self.descending {
            cmp.reverse()
        } else {
            cmp
        }
    }
}

impl CompatibleWith<InMemory> for RawOrder {
    type Input = SeqRecord;
}

#[cfg(feature = "native-sequence-sort")]
impl CompatibleWith<DryIceCodec> for RawOrder {
    type Input = SeqRecord;
}

impl DedupBy {
    /// Decode the shared adapter option.
    ///
    /// # Errors
    /// An unknown key was supplied.
    pub fn parse(value: &str) -> Result<Self, EngineError> {
        match value {
            "id" => Ok(Self::Id),
            "sequence" => Ok(Self::Sequence),
            "sequence-quality" => Ok(Self::SequenceQuality),
            _ => Err(EngineError::InvalidArgument(format!(
                "unknown sort dedup key: {value}"
            ))),
        }
    }
}

struct AdjacentRecords {
    by: DedupBy,
    filter: RecordDedup,
}

impl AdjacentRecords {
    fn new(by: DedupBy) -> Self {
        let filter = match by {
            DedupBy::Id => RecordDedup::by_name(),
            DedupBy::Sequence => RecordDedup::by_sequence(),
            DedupBy::SequenceQuality => RecordDedup::by_sequence_and_quality(),
        };
        Self { by, filter }
    }

    fn accept(&mut self, [id, _, sequence, quality]: [&[u8]; 4]) -> bool {
        let key = match self.by {
            DedupBy::Id => SeqRecordView::new(id, &[], &[]),
            DedupBy::Sequence => SeqRecordView::new(&[], sequence, &[]),
            DedupBy::SequenceQuality => SeqRecordView::new(&[], sequence, quality),
        };
        if self.filter.matches(&key) {
            return false;
        }
        self.filter.update(&key);
        true
    }
}

/// An accepting sorter borrowing the arena of one sorting operation.
#[cfg(feature = "native-sequence-sort")]
pub struct FastqSequenceSorter<'arena> {
    sorter: ExternalRawSorter<'arena>,
    header: Vec<u8>,
    dedup: Option<AdjacentRecords>,
}

#[cfg(feature = "native-sequence-sort")]
impl<'arena> FastqSequenceSorter<'arena> {
    /// Create an exact/raw sorter in caller-owned storage.
    pub fn new(options: FastqSequenceSortOptions, arena: &'arena mut SeqRecordArena) -> Self {
        let mut merge = MergeConfig::default();
        merge.temp_dir = options.temp_dir;
        let sorter = Builder::new()
            .sort_by_unkeyed(RawOrder {
                by: options.by,
                descending: options.descending,
            })
            .measured_budget(options.memory_budget)
            .merge_config(merge)
            .arena(arena)
            .build();
        Self {
            sorter,
            header: Vec::new(),
            dedup: options.dedup.map(AdjacentRecords::new),
        }
    }

    /// Validate the batch, then copy borrowed record views into the arena.
    ///
    /// # Errors
    /// Invalid offsets or unequal sequence and quality lengths, or a spill failure.
    pub fn push_batch(&mut self, batch: &FastqBatch) -> Result<(), EngineError> {
        visit_input(batch, SortFormat::Fastq, &mut self.header, |row| {
            self.sorter.push(&row).map_err(sort_error)
        })
    }

    /// Finish ingestion, then visit borrowed decoded fields in output order.
    ///
    /// `ready` runs after spill/merge initialization and before visiting output.
    /// Field order is ID, description, sequence, quality.
    ///
    /// # Errors
    /// Finalization, run decoding, or an error returned by either callback.
    pub fn finish_input(
        self,
        ready: impl FnOnce() -> Result<(), EngineError>,
        mut visit: impl FnMut([&[u8]; 4]) -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        let mut dedup = self.dedup;
        let mut visit_record = |record: &_| {
            let fields = output_fields(record)?;
            if dedup.as_mut().is_none_or(|filter| filter.accept(fields)) {
                visit(fields)?;
            }
            Ok(())
        };
        let output = self.sorter.finish().map_err(sort_error)?;
        ready()?;
        let result = output.items().try_for_each(&mut visit_record);
        result.map_err(|error| match error {
            SortedItemsError::Source(error) => sort_error(error),
            SortedItemsError::Sink(error) => error,
        })
    }
}

pub(super) fn visit_input(
    batch: &FastqBatch,
    format: SortFormat,
    header: &mut Vec<u8>,
    mut push: impl FnMut(SeqRecordView<'_>) -> Result<(), EngineError>,
) -> Result<(), EngineError> {
    let columns = [
        (&batch.name_data, &batch.name_offsets),
        (&batch.description_data, &batch.description_offsets),
        (&batch.sequence_data, &batch.sequence_offsets),
        (&batch.quality_data, &batch.quality_offsets),
    ];
    let count = batch.count as usize;
    let expected = count.checked_add(1).ok_or_else(|| {
        EngineError::InvalidOffsets("sequence sort: record count exceeds offset capacity".into())
    })?;
    for (data, offsets) in columns {
        validate_offsets(offsets, data.len())?;
        if offsets.len() != expected
            || offsets.first() != Some(&0)
            || offsets.last().map(|&offset| offset as usize) != Some(data.len())
        {
            return Err(EngineError::InvalidOffsets(
                "sequence sort: offsets do not cover the batch".into(),
            ));
        }
    }
    for index in 0..count {
        let [name, description, sequence, quality] =
            columns.map(|(data, offsets)| field_at(data, offsets, index));
        if format == SortFormat::Fasta && !quality.is_empty() {
            return Err(EngineError::InvalidArgument(
                "sequence sort: FASTA cannot have quality".into(),
            ));
        }
        if format == SortFormat::Fastq && sequence.len() != quality.len() {
            return Err(EngineError::InvalidArgument(format!(
                "sequence sort: FASTQ record {index} has sequence length {} and quality length {}",
                sequence.len(),
                quality.len()
            )));
        }
        let name_len = u32::try_from(name.len()).map_err(|_| {
            EngineError::InvalidArgument("sequence sort: record name exceeds u32 length".into())
        })?;
        header.clear();
        header.extend_from_slice(&name_len.to_le_bytes());
        header.extend_from_slice(name);
        header.extend_from_slice(description);
        push(SeqRecordView::new(header, sequence, quality))?;
    }
    Ok(())
}

pub(super) fn output_fields(record: &impl SeqRecordParts) -> Result<[&[u8]; 4], EngineError> {
    let (id, description) = split_definition(record.name()).ok_or_else(|| {
        EngineError::InvalidArgument("sequence sort: invalid stored definition".into())
    })?;
    Ok([id, description, record.sequence(), record.quality()])
}

fn sort_error(error: impl std::error::Error + Send + Sync + 'static) -> EngineError {
    EngineError::SequenceSort(Box::new(error))
}

fn field_at<'a>(data: &'a [u8], offsets: &[u32], index: usize) -> &'a [u8] {
    let start = offsets[index] as usize;
    let end = offsets[index + 1] as usize;
    &data[start..end]
}

fn split_definition(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
    let name_len = u32::from_le_bytes(*bytes.first_chunk()?) as usize;
    let end = 4usize.checked_add(name_len)?;
    Some((bytes.get(4..end)?, bytes.get(end..)?))
}

#[cfg(all(test, feature = "native-sequence-sort"))]
mod tests {
    use super::*;

    fn row(id: &[u8], description: &[u8], sequence: &[u8], quality: &[u8]) -> FastqBatch {
        let offsets = |field: &[u8]| vec![0, u32::try_from(field.len()).expect("fixture length")];
        FastqBatch {
            count: 1,
            name_data: id.to_vec(),
            name_offsets: offsets(id),
            description_data: description.to_vec(),
            description_offsets: offsets(description),
            sequence_data: sequence.to_vec(),
            sequence_offsets: offsets(sequence),
            quality_data: quality.to_vec(),
            quality_offsets: offsets(quality),
        }
    }

    #[test]
    fn sorts_original_sequence_bytes_across_batches() -> Result<(), EngineError> {
        for descending in [false, true] {
            let mut arena = SeqRecordArena::new();
            let mut sorter = FastqSequenceSorter::new(
                FastqSequenceSortOptions {
                    descending,
                    by: RawSortBy::Sequence,
                    memory_budget: 1,
                    temp_dir: None,
                    dedup: None,
                },
                &mut arena,
            );
            sorter.push_batch(&row(b"lowercase", b"read description", b"a", b"I"))?;
            sorter.push_batch(&row(b"uppercase", b"", b"C", b"!"))?;
            sorter.push_batch(&row(b"same sequence", b"", b"C", b"I"))?;
            let mut output = Vec::new();
            sorter.finish_input(
                || Ok(()),
                |fields| {
                    output.push(fields.map(<[u8]>::to_vec));
                    Ok(())
                },
            )?;
            let mut expected = vec![
                [b"uppercase".to_vec(), vec![], b"C".to_vec(), b"!".to_vec()],
                [
                    b"same sequence".to_vec(),
                    vec![],
                    b"C".to_vec(),
                    b"I".to_vec(),
                ],
                [
                    b"lowercase".to_vec(),
                    b"read description".to_vec(),
                    b"a".to_vec(),
                    b"I".to_vec(),
                ],
            ];
            if descending {
                expected.reverse();
            }
            assert_eq!(output, expected);
        }
        Ok(())
    }
}
