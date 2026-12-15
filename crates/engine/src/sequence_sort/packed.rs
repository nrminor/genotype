use std::{cmp::Ordering, convert::Infallible};

use super::SortRecord;
#[cfg(feature = "native-sequence-sort")]
use spillover::key::{EstimateKeyMemory, KeyMemory};
use spillover::{
    compare::Compare,
    key::{DeriveKey, KeyedOrder},
    InMemoryBuilder,
};
use spillover_bio::{key::PackedSequenceKey, SeqRecordParts, SeqRecordView};
#[cfg(feature = "native-sequence-sort")]
use spillover_bio::{sort::CompatibleWith, DryIceCodec};

#[derive(Clone, Copy)]
pub(super) struct PackedOrder<const N: usize> {
    pub(super) descending: bool,
}

impl<const N: usize> PackedOrder<N> {
    fn direction(self, order: Ordering) -> Ordering {
        if self.descending {
            order.reverse()
        } else {
            order
        }
    }
}

impl<const N: usize> KeyedOrder for PackedOrder<N> {
    type StoredKey = PackedSequenceKey<N>;
    fn compare_keys(&self, a: &Self::StoredKey, b: &Self::StoredKey) -> Ordering {
        self.direction(a.cmp(b))
    }
}

impl<const N: usize, R: SeqRecordParts + ?Sized> DeriveKey<R> for PackedOrder<N> {
    fn derive_key(&self, row: &R) -> PackedSequenceKey<N> {
        PackedSequenceKey::from_sequence(row.sequence())
    }
}

impl<const N: usize, R: SortRecord + ?Sized> Compare<R> for PackedOrder<N> {
    // The keyed sorter calls this only to break ties between equal stored keys.
    fn compare(&self, a: &R, b: &R) -> Ordering {
        self.direction(a.sequence_order(b))
    }
}

#[cfg(feature = "native-sequence-sort")]
impl<const N: usize, R> EstimateKeyMemory<R> for PackedOrder<N> {
    fn estimate_key_memory(&self, _: &R) -> KeyMemory {
        KeyMemory::NONE
    }
}

#[cfg(feature = "native-sequence-sort")]
impl<const N: usize, S, Q, H, T> CompatibleWith<DryIceCodec<S, Q, H, T>> for PackedOrder<N> {}

struct ByPacked<const N: usize>(PackedOrder<N>);

impl<const N: usize> Compare<(PackedSequenceKey<N>, SeqRecordView<'_>)> for ByPacked<N> {
    fn compare(
        &self,
        (a_key, a): &(PackedSequenceKey<N>, SeqRecordView<'_>),
        (b_key, b): &(PackedSequenceKey<N>, SeqRecordView<'_>),
    ) -> Ordering {
        self.0
            .compare_keys(a_key, b_key)
            .then_with(|| self.0.compare(a, b))
    }
}

pub(super) fn sort<'a, const N: usize>(
    input: impl Iterator<Item = SeqRecordView<'a>>,
    descending: bool,
) -> impl Iterator<Item = SeqRecordView<'a>> {
    let order = PackedOrder::<N> { descending };
    let records = input.map(|row| (order.derive_key(&row), row)).collect();
    InMemoryBuilder::new()
        .sort_by(ByPacked(order))
        .build_from(records)
        .finish()
        .map(|row: Result<_, Infallible>| match row {
            Ok((_, record)) => record,
            Err(never) => match never {},
        })
}
