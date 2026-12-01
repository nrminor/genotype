use std::cmp::Ordering;

#[cfg(feature = "native-sequence-sort")]
use dryice::{Bytes8Key, NameCodec, QualityCodec, SequenceCodec};
use spillover::compare::Compare;
#[cfg(feature = "native-sequence-sort")]
use spillover::key::{DeriveKey, EstimateKeyMemory, KeyMemory, KeyedOrder};
#[cfg(feature = "native-sequence-sort")]
use spillover_bio::{sort::CompatibleWith, DryIceCodec, SeqRecord};
use spillover_bio::{SeqRecordParts, SeqRecordView};

use super::ScoreBy;

#[derive(Clone, Copy)]
pub(super) struct ScoreOrder {
    pub(super) descending: bool,
    pub(super) by: ScoreBy,
}

impl ScoreOrder {
    pub(super) fn score(self, record: &impl SeqRecordParts) -> f64 {
        match self.by {
            ScoreBy::Gc => gc(record.sequence()),
            ScoreBy::Quality(offset) => crate::quality::quality_avg(record.quality(), offset),
        }
    }

    fn compare_score(self, a: f64, b: f64) -> Ordering {
        if self.descending {
            b.total_cmp(&a)
        } else {
            a.total_cmp(&b)
        }
    }
}

#[allow(clippy::cast_precision_loss, reason = "Record lengths fit in u32")]
fn gc(sequence: &[u8]) -> f64 {
    if sequence.is_empty() {
        return 0.0;
    }
    let strong = sequence
        .iter()
        .filter(|byte| matches!(byte, b'G' | b'g' | b'C' | b'c' | b'S' | b's'))
        .count();
    strong as f64 / sequence.len() as f64
}

impl Compare<(f64, SeqRecordView<'_>)> for ScoreOrder {
    fn compare(&self, a: &(f64, SeqRecordView<'_>), b: &(f64, SeqRecordView<'_>)) -> Ordering {
        self.compare_score(a.0, b.0)
    }
}

/// A spill order compares the stored score; equal keys have no tie-break.
#[cfg(feature = "native-sequence-sort")]
pub(super) struct StoredScoreOrder(pub(super) ScoreOrder);

#[cfg(feature = "native-sequence-sort")]
impl<R> Compare<R> for StoredScoreOrder {
    fn compare(&self, _: &R, _: &R) -> Ordering {
        Ordering::Equal
    }
}

#[cfg(feature = "native-sequence-sort")]
impl<
        S: SequenceCodec + Copy + 'static,
        Q: QualityCodec + Copy + 'static,
        N: NameCodec + Copy + 'static,
    > CompatibleWith<DryIceCodec<S, Q, N>> for StoredScoreOrder
{
    type Input = SeqRecord;
}

#[cfg(feature = "native-sequence-sort")]
impl KeyedOrder for StoredScoreOrder {
    type StoredKey = Bytes8Key;
    fn compare_keys(&self, a: &Bytes8Key, b: &Bytes8Key) -> Ordering {
        self.0
            .compare_score(f64::from_be_bytes(a.0), f64::from_be_bytes(b.0))
    }
}

#[cfg(feature = "native-sequence-sort")]
impl<R: SeqRecordParts> DeriveKey<R> for StoredScoreOrder {
    fn derive_key(&self, row: &R) -> Bytes8Key {
        Bytes8Key(self.0.score(row).to_be_bytes())
    }
}

#[cfg(feature = "native-sequence-sort")]
impl<R> EstimateKeyMemory<R> for StoredScoreOrder {
    fn estimate_key_memory(&self, _: &R) -> KeyMemory {
        KeyMemory::NONE
    }
}
