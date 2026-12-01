//! Arena-backed native FASTQ sorting.

use std::path::PathBuf;

use spillover::{
    chunk::Sequential,
    compare::Reverse,
    dedup::NoDedup,
    merge::MergeConfig,
    sorter::{MeasuredArena, Sorter, Unkeyed},
    SortedItemsError,
};
pub use spillover_bio::SeqRecordArena;
use spillover_bio::{
    sort::UnkeyedSequenceOrder, Builder, DryIceCodec, SeqRecordParts, SeqRecordView,
};

use crate::{fastq::FastqBatch, validate_offsets, EngineError};

type ExactSorter<'a, O> =
    Sorter<(), O, DryIceCodec, (), NoDedup, Sequential, Unkeyed, MeasuredArena<'a, SeqRecordArena>>;

/// Options for native exact sorting.
#[derive(Debug)]
pub struct FastqSequenceSortOptions {
    pub descending: bool,
    pub memory_budget: usize,
    pub temp_dir: Option<PathBuf>,
}

/// An accepting sorter borrowing the arena of one sorting operation.
pub struct FastqSequenceSorter<'arena> {
    sorter: SorterKind<'arena>,
    header: Vec<u8>,
}

enum SorterKind<'arena> {
    Asc(ExactSorter<'arena, UnkeyedSequenceOrder>),
    Desc(ExactSorter<'arena, Reverse<UnkeyedSequenceOrder>>),
}

impl<'arena> FastqSequenceSorter<'arena> {
    /// Create an exact/raw sorter in caller-owned storage.
    pub fn new(options: FastqSequenceSortOptions, arena: &'arena mut SeqRecordArena) -> Self {
        let mut merge = MergeConfig::default();
        merge.temp_dir = options.temp_dir;
        let builder = Builder::new()
            .measured_budget(options.memory_budget)
            .merge_config(merge)
            .arena(arena);
        let sorter = if options.descending {
            SorterKind::Desc(
                builder
                    .sort_by_unkeyed(Reverse(UnkeyedSequenceOrder))
                    .build(),
            )
        } else {
            SorterKind::Asc(builder.sort_by_sequence_exact().build())
        };
        Self {
            sorter,
            header: Vec::new(),
        }
    }

    /// Validate the batch, then copy borrowed record views into the arena.
    ///
    /// # Errors
    /// Invalid offsets or unequal sequence and quality lengths, or a spill failure.
    pub fn push_batch(&mut self, batch: &FastqBatch) -> Result<(), EngineError> {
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
            if sequence.len() != quality.len() {
                return Err(EngineError::InvalidArgument(format!(
                    "sequence sort: FASTQ record {index} has sequence length {} and quality length {}",
                    sequence.len(), quality.len()
                )));
            }
            let name_len = u32::try_from(name.len()).map_err(|_| {
                EngineError::InvalidArgument("sequence sort: record name exceeds u32 length".into())
            })?;
            self.header.clear();
            self.header.extend_from_slice(&name_len.to_le_bytes());
            self.header.extend_from_slice(name);
            self.header.extend_from_slice(description);
            let row = SeqRecordView::new(&self.header, sequence, quality);
            match &mut self.sorter {
                SorterKind::Asc(sorter) => sorter.push(&row).map_err(sort_error)?,
                SorterKind::Desc(sorter) => sorter.push(&row).map_err(sort_error)?,
            }
        }
        Ok(())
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
        let mut visit_record = |record: &_| visit_fields(record, &mut visit);
        let result = match self.sorter {
            SorterKind::Asc(sorter) => {
                let output = sorter.finish().map_err(sort_error)?;
                ready()?;
                output.items().try_for_each(&mut visit_record)
            }
            SorterKind::Desc(sorter) => {
                let output = sorter.finish().map_err(sort_error)?;
                ready()?;
                output.items().try_for_each(&mut visit_record)
            }
        };
        result.map_err(|error| match error {
            SortedItemsError::Source(error) => sort_error(error),
            SortedItemsError::Sink(error) => error,
        })
    }
}

fn visit_fields(
    record: &impl SeqRecordParts,
    visit: &mut impl FnMut([&[u8]; 4]) -> Result<(), EngineError>,
) -> Result<(), EngineError> {
    let (id, description) = decode_definition(record.name())?;
    visit([id, description, record.sequence(), record.quality()])
}

fn sort_error(error: impl std::error::Error + Send + Sync + 'static) -> EngineError {
    EngineError::SequenceSort(Box::new(error))
}

fn field_at<'a>(data: &'a [u8], offsets: &[u32], index: usize) -> &'a [u8] {
    let start = offsets[index] as usize;
    let end = offsets[index + 1] as usize;
    &data[start..end]
}

fn decode_definition(bytes: &[u8]) -> Result<(&[u8], &[u8]), EngineError> {
    let Some(prefix) = bytes.get(..4) else {
        return Err(EngineError::InvalidArgument(
            "sequence sort: stored FASTQ definition is truncated".to_owned(),
        ));
    };
    let name_len = u32::from_le_bytes(prefix.try_into().map_err(|_| {
        EngineError::InvalidArgument("sequence sort: invalid definition length".to_owned())
    })?) as usize;
    let name_end = 4usize.checked_add(name_len).ok_or_else(|| {
        EngineError::InvalidArgument("sequence sort: stored FASTQ name length overflow".into())
    })?;
    if name_end > bytes.len() {
        return Err(EngineError::InvalidArgument(
            "sequence sort: stored FASTQ name length exceeds definition length".to_owned(),
        ));
    }
    Ok((&bytes[4..name_end], &bytes[name_end..]))
}

#[cfg(test)]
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
                    memory_budget: 1,
                    temp_dir: None,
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
