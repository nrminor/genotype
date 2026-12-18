use std::cmp::Ordering;

use super::SortRecord;
#[cfg(feature = "native-sequence-sort")]
use spillover::key::{EstimateKeyMemory, KeyMemory};
use spillover::{
    compare::Compare,
    key::{DeriveKey, KeyedOrder},
};
use spillover_bio::{
    key::PackedSequenceKey, sort::SequenceOrder, InMemoryBuilder, SeqRecordParts, SeqRecordView,
};
#[cfg(feature = "native-sequence-sort")]
use spillover_bio::{sort::CompatibleWith, DryIceCodec};

#[derive(Clone, Copy)]
pub(super) struct PackedOrder<const N: usize> {
    primary: SequenceOrder<N>,
    descending: bool,
}

impl<const N: usize> PackedOrder<N> {
    pub(super) fn new(primary: SequenceOrder<N>, descending: bool) -> Self {
        Self {
            primary,
            descending,
        }
    }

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
        self.direction(self.primary.compare_keys(a, b))
    }
}

impl<const N: usize, R: SeqRecordParts + ?Sized> DeriveKey<R> for PackedOrder<N> {
    fn derive_key(&self, row: &R) -> PackedSequenceKey<N> {
        self.primary.derive_key(row)
    }
}

impl<const N: usize, R: SortRecord + ?Sized> Compare<R> for PackedOrder<N> {
    // Equal stored keys need only the raw tie-break, not another prefix packing pass.
    fn compare(&self, a: &R, b: &R) -> Ordering {
        self.direction(a.sequence_order(b))
    }
}

#[cfg(feature = "native-sequence-sort")]
impl<const N: usize, R: SeqRecordParts + ?Sized> EstimateKeyMemory<R> for PackedOrder<N> {
    fn estimate_key_memory(&self, row: &R) -> KeyMemory {
        self.primary.estimate_key_memory(row)
    }
}

#[cfg(feature = "native-sequence-sort")]
impl<const N: usize, S, Q, H, T> CompatibleWith<DryIceCodec<S, Q, H, T>> for PackedOrder<N> {}

impl<const N: usize> Compare<(PackedSequenceKey<N>, SeqRecordView<'_>)> for PackedOrder<N> {
    fn compare(
        &self,
        (a_key, a): &(PackedSequenceKey<N>, SeqRecordView<'_>),
        (b_key, b): &(PackedSequenceKey<N>, SeqRecordView<'_>),
    ) -> Ordering {
        self.compare_keys(a_key, b_key)
            .then_with(|| self.compare(a, b))
    }
}

pub(super) fn sort<'a, const N: usize>(
    input: impl Iterator<Item = SeqRecordView<'a>>,
    primary: SequenceOrder<N>,
    descending: bool,
) -> impl Iterator<Item = SeqRecordView<'a>> {
    let order = PackedOrder::new(primary, descending);
    let mut records: Vec<_> = input.map(|row| (primary.derive_key(&row), row)).collect();
    InMemoryBuilder::new()
        .sort_by(order)
        .sort_slice(&mut records);
    records.into_iter().map(|(_, row)| row)
}
