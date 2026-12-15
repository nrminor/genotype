//! Arena-backed sequence sorting and shared packed field framing.

#[cfg(feature = "native-sequence-sort")]
mod external;
mod memory;
mod packed;
mod pair_codec;
pub use pair_codec::{PairBatch, PairedSequenceSorter};
mod score;

#[cfg(feature = "native-sequence-sort")]
pub use external::{ExternalSequenceSorter, ExternalSortOptions, ExternalSortOutput, RunCodecs};
pub use memory::MemorySequenceSorter;

use crate::{fastq::FastqBatch, validate_offsets, EngineError};
use spillover::compare::Compare;
use spillover::dedup::AdjacentDeduplicator;
pub use spillover_bio::SeqRecordArena;
use spillover_bio::{codec::Compression, sort::RecordDedup, SeqRecordParts, SeqRecordView};
use std::{cmp::Ordering, path::PathBuf};

/// Settings shared by native single-record and paired temporary runs.
#[derive(Debug)]
pub struct SpillOptions {
    pub memory_budget: usize,
    pub temp_dir: Option<PathBuf>,
    pub compression: Compression,
}

#[cfg(feature = "native-sequence-sort")]
impl SpillOptions {
    /// # Errors
    /// An explicit budget must be positive and the compression backend must be known.
    pub fn parse(
        budget: Option<u32>,
        temp_dir: Option<String>,
        compression: Option<String>,
    ) -> Result<Self, EngineError> {
        if budget == Some(0) {
            return Err(EngineError::InvalidArgument(
                "memory budget must be positive".into(),
            ));
        }
        let compression =
            compression.map_or(Ok(Compression::Zstd), |value| match value.as_str() {
                "zstd" => Ok(Compression::Zstd),
                "lz4" => Ok(Compression::Lz4),
                "snappy" => Ok(Compression::Snappy),
                "none" => Ok(Compression::None),
                other => Err(EngineError::InvalidArgument(format!(
                    "unsupported spill compression: {other}"
                ))),
            })?;

        Ok(Self {
            memory_budget: budget.unwrap_or(1 << 30) as usize,
            temp_dir: temp_dir.map(PathBuf::from),
            compression,
        })
    }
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
    Length,
}

/// The field or score to order by.
#[derive(Debug, Clone, Copy)]
pub enum SortBy {
    Raw(RawSortBy),
    Scored(ScoreBy),
    Illumina,
    PairedEnd,
    LongRead,
}

/// A score calculated once per record.
#[derive(Debug, Clone, Copy)]
pub enum ScoreBy {
    Gc,
    /// Mean quality with the selected ASCII offset.
    Quality(u8),
}

impl SortBy {
    /// Decode the adapter's sort order.
    ///
    /// # Errors
    /// An unknown order was supplied.
    pub fn parse(value: &str, quality_encoding: &str) -> Result<Self, EngineError> {
        match value {
            "sequence" => Ok(Self::Raw(RawSortBy::Sequence)),
            "id" => Ok(Self::Raw(RawSortBy::Id)),
            "length" => Ok(Self::Raw(RawSortBy::Length)),
            "gc" => Ok(Self::Scored(ScoreBy::Gc)),
            "sequence-illumina" => Ok(Self::Illumina),
            "sequence-paired-end" => Ok(Self::PairedEnd),
            "sequence-long-read" => Ok(Self::LongRead),
            "quality" => {
                let offset = match quality_encoding {
                    "phred33" => 33,
                    "phred64" | "solexa" => 64,
                    _ => {
                        return Err(EngineError::InvalidArgument(format!(
                            "unknown FASTQ encoding: {quality_encoding}"
                        )))
                    }
                };
                Ok(Self::Scored(ScoreBy::Quality(offset)))
            }
            _ => Err(EngineError::InvalidArgument(format!(
                "unknown sort order: {value}"
            ))),
        }
    }

    /// # Errors
    /// Mean-quality sorting requires FASTQ input.
    pub fn validate_format(self, format: SortFormat) -> Result<(), EngineError> {
        if matches!(self, Self::Scored(ScoreBy::Quality(_))) && format == SortFormat::Fasta {
            return Err(EngineError::InvalidArgument(
                "mean-quality sorting requires FASTQ input".into(),
            ));
        }
        Ok(())
    }
}

/// The packed batch has an empty quality column for FASTA. Keep the same
/// comparison for arena views and decoded runs, including FASTQ quality ties.
trait SortRecord: SeqRecordParts {
    fn quality_column(&self) -> &[u8];

    fn sequence_order(&self, other: &Self) -> Ordering {
        self.sequence()
            .cmp(other.sequence())
            .then_with(|| self.quality_column().cmp(other.quality_column()))
    }
}

impl<T: Copy> SortRecord for SeqRecordView<'_, T> {
    fn quality_column(&self) -> &[u8] {
        self.into_unchecked().quality()
    }
}

struct RawOrder {
    by: RawSortBy,
    descending: bool,
    names: NameMode,
}

impl<R: SortRecord + ?Sized> Compare<R> for RawOrder {
    fn compare(&self, a: &R, b: &R) -> Ordering {
        let cmp = match self.by {
            RawSortBy::Sequence => a.sequence_order(b),
            RawSortBy::Length => a.sequence().len().cmp(&b.sequence().len()),
            RawSortBy::Id => {
                let a = self.names.definition(a.name()).map(|fields| fields.0);
                let b = self.names.definition(b.name()).map(|fields| fields.0);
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

/// Track consecutive matches among decoded sort rows.
pub struct AdjacentRecords {
    by: DedupBy,
    filter: RecordDedup,
}

impl AdjacentRecords {
    /// Select which decoded fields identify adjacent matches.
    #[must_use]
    pub fn new(by: DedupBy) -> Self {
        let filter = match by {
            DedupBy::Id => RecordDedup::by_name(),
            DedupBy::Sequence => RecordDedup::by_sequence(),
            DedupBy::SequenceQuality => RecordDedup::by_sequence_and_quality(),
        };
        Self { by, filter }
    }

    /// Keep the first row in a matching group and update the representative.
    pub fn accept(&mut self, [id, _, sequence, quality]: [&[u8]; 4]) -> bool {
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

/// A packed output batch with the same byte and row limits on both backends.
/// An oversized row can be emitted alone.
pub struct SortOutputBatch {
    batch: FastqBatch,
    bytes: usize,
}

impl Default for SortOutputBatch {
    fn default() -> Self {
        Self {
            batch: FastqBatch::empty(),
            bytes: Self::OFFSETS_BYTES,
        }
    }
}

impl SortOutputBatch {
    const TARGET_BYTES: usize = 4 * 1024 * 1024;
    const OFFSETS_BYTES: usize = 4 * size_of::<u32>();

    /// Encoded payload plus all four offsets for one row.
    #[must_use]
    pub fn row_bytes(fields: [&[u8]; 4]) -> Option<usize> {
        fields.iter().try_fold(Self::OFFSETS_BYTES, |bytes, field| {
            bytes.checked_add(field.len())
        })
    }

    /// Whether this row needs to start a fresh batch.
    #[must_use]
    pub fn needs_rollover(&self, row_bytes: usize) -> bool {
        self.batch.count != 0 && self.bytes.saturating_add(row_bytes) > Self::TARGET_BYTES
    }

    /// Append the decoded fields and account for their encoded size.
    ///
    /// # Errors
    /// The row does not fit in the packed representation.
    pub fn push(&mut self, fields: [&[u8]; 4], row_bytes: usize) -> Result<(), EngineError> {
        self.batch.push_row(fields)?;
        self.bytes = self.bytes.saturating_add(row_bytes);
        Ok(())
    }

    /// Whether the current batch is ready to return.
    #[must_use]
    pub fn is_full(&self, max_records: u32) -> bool {
        self.batch.count >= max_records || self.bytes >= Self::TARGET_BYTES
    }

    /// Return the accumulated rows, or no batch if none were accepted.
    #[must_use]
    pub fn into_batch(self) -> Option<FastqBatch> {
        (self.batch.count != 0).then_some(self.batch)
    }
}

struct SortInput {
    format: SortFormat,
    names: NameMode,
    header: Vec<u8>,
}

impl SortInput {
    fn new(format: SortFormat, names: NameMode) -> Self {
        Self {
            format,
            names,
            header: Vec::new(),
        }
    }

    #[cfg(feature = "native-sequence-sort")]
    fn into_name_mode(self) -> NameMode {
        self.names
    }

    fn push_batch(
        &mut self,
        batch: &FastqBatch,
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
            EngineError::InvalidOffsets(
                "sequence sort: record count exceeds offset capacity".into(),
            )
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
            if self.format == SortFormat::Fasta && !quality.is_empty() {
                return Err(EngineError::InvalidArgument(
                    "sequence sort: FASTA cannot have quality".into(),
                ));
            }
            if self.format == SortFormat::Fastq && sequence.len() != quality.len() {
                return Err(EngineError::InvalidArgument(format!(
                    "sequence sort: FASTQ record {index} has sequence length {} and quality length {}",
                    sequence.len(),
                    quality.len()
                )));
            }
            self.names.frame(&mut self.header, name, description)?;
            push(SeqRecordView::new(&self.header, sequence, quality))?;
        }
        Ok(())
    }
}

fn output_fields(
    record: &(impl SortRecord + ?Sized),
    names: NameMode,
) -> Result<[&[u8]; 4], EngineError> {
    let (id, description) = if names.is_omitted() {
        (&[][..], &[][..])
    } else {
        names.definition(record.name()).ok_or_else(|| {
            EngineError::InvalidArgument("sequence sort: invalid stored definition".into())
        })?
    };
    Ok([id, description, record.sequence(), record.quality_column()])
}

fn sort_error(error: impl std::error::Error + Send + Sync + 'static) -> EngineError {
    EngineError::SequenceSort(Box::new(error))
}

fn field_at<'a>(data: &'a [u8], offsets: &[u32], index: usize) -> &'a [u8] {
    let start = offsets[index] as usize;
    let end = offsets[index + 1] as usize;
    &data[start..end]
}

#[derive(Clone, Copy, Debug, Default)]
enum NameMode {
    #[default]
    Raw,
    #[cfg(feature = "native-sequence-sort")]
    Split,
    #[cfg(feature = "native-sequence-sort")]
    Omitted,
}

impl NameMode {
    fn is_split(self) -> bool {
        match self {
            Self::Raw => false,
            #[cfg(feature = "native-sequence-sort")]
            Self::Split => true,
            #[cfg(feature = "native-sequence-sort")]
            Self::Omitted => false,
        }
    }

    fn is_omitted(self) -> bool {
        match self {
            Self::Raw => false,
            #[cfg(feature = "native-sequence-sort")]
            Self::Split => false,
            #[cfg(feature = "native-sequence-sort")]
            Self::Omitted => true,
        }
    }

    fn frame(self, header: &mut Vec<u8>, id: &[u8], description: &[u8]) -> Result<(), EngineError> {
        header.clear();
        if self.is_split() {
            if id.contains(&b' ') {
                return Err(EngineError::InvalidArgument(
                    "split names require IDs without ASCII spaces".into(),
                ));
            }
            header.extend_from_slice(id);
            if !description.is_empty() {
                header.push(b' ');
                header.extend_from_slice(description);
            }
            return Ok(());
        }
        let len = u32::try_from(id.len()).map_err(|_| {
            EngineError::InvalidArgument("sequence sort: record name exceeds u32 length".into())
        })?;
        header.extend_from_slice(&len.to_le_bytes());
        header.extend_from_slice(id);
        header.extend_from_slice(description);
        Ok(())
    }

    fn definition(self, header: &[u8]) -> Option<(&[u8], &[u8])> {
        if self.is_split() {
            return Some(match header.iter().position(|&byte| byte == b' ') {
                Some(split) => (&header[..split], &header[split + 1..]),
                None => (header, &[]),
            });
        }
        if self.is_omitted() && header.is_empty() {
            return Some((&[], &[]));
        }
        split_definition(header)
    }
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
            let prepared = {
                let mut arena = SeqRecordArena::new();
                let mut sorter = ExternalSequenceSorter::new(
                    ExternalSortOptions {
                        format: SortFormat::Fastq,
                        descending,
                        by: SortBy::Raw(RawSortBy::Sequence),
                        spill: SpillOptions::parse(Some(1), None, None)?,
                        codecs: RunCodecs::default(),
                    },
                    &mut arena,
                );
                sorter.push_batch(&row(b"lowercase", b"read description", b"a", b"I"))?;
                sorter.push_batch(&row(b"uppercase", b"", b"C", b"!"))?;
                sorter.push_batch(&row(b"same sequence", b"", b"C", b"I"))?;
                sorter.begin_output()?
            };
            let mut output = Vec::new();
            prepared.visit(|fields| {
                output.push(fields.map(<[u8]>::to_vec));
                Ok(())
            })?;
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
