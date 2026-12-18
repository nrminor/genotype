//! Checked metadata envelope over Spillover's raw orphan-pair run codec.
//!
//! Names in the temporary run contain a length-delimited original ID and
//! application metadata. The comparison view exposes only the original ID.

#[cfg(feature = "native-sequence-sort")]
use spillover::codec::{Codec, CodecCursor, CodecWriter, EncodeRun, TakeOwned};
use spillover::{compare::Compare, GetSize};

#[cfg(feature = "native-sequence-sort")]
use spillover_bio::codec::{Compression, DryIceCodec, OrphanPairCodec, OrphanPairCodecError};
use spillover_bio::{sort::ORPHAN_PAIR_SEQUENCE_EXACT_ORDER, ReadPair, SeqRecord, SeqRecordView};

use super::SpillOptions;
#[cfg(feature = "native-sequence-sort")]
use std::io::{Read, Write};
use std::{
    cmp::Ordering,
    ops::Range,
    task::{Context, Poll, Waker},
};

type RawPair = ReadPair<SeqRecord, Option<SeqRecord>>;

#[cfg(feature = "native-sequence-sort")]
type RawOrphanPairCodec = OrphanPairCodec<DryIceCodec>;

#[derive(Debug)]
pub(super) enum PairCodecError {
    #[cfg(feature = "native-sequence-sort")]
    Spill(OrphanPairCodecError),
    InvalidFrame,
}

impl std::fmt::Display for PairCodecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            #[cfg(feature = "native-sequence-sort")]
            Self::Spill(e) => write!(f, "orphan pair run: {e}"),
            Self::InvalidFrame => f.write_str("invalid paired FASTQ metadata frame"),
        }
    }
}

impl std::error::Error for PairCodecError {}

#[cfg(feature = "native-sequence-sort")]
impl From<OrphanPairCodecError> for PairCodecError {
    fn from(e: OrphanPairCodecError) -> Self {
        Self::Spill(e)
    }
}

// Per-read frame: u32 ID length, ID, description-presence byte, u32 description
// length, description, and a quality-encoding byte (0: Phred+33,
// 1: Phred+64, 2: Solexa). The leading record additionally carries u32 pair ID
// length, pair ID, and one byte identifying the original leading side.
#[derive(Debug)]
struct ReadFrameMetadata {
    id: Range<usize>,
    description: Option<Range<usize>>,
    encoding: u8,
    pair_id: Option<Range<usize>>,
    side: Option<u8>,
}

fn take_field(frame: &[u8], offset: &mut usize) -> Option<Range<usize>> {
    let end = offset.checked_add(4)?;
    let len = u32::from_le_bytes(frame.get(*offset..end)?.try_into().ok()?) as usize;
    let start = end;
    let end = start.checked_add(len)?;
    frame.get(start..end)?;
    *offset = end;
    Some(start..end)
}

fn parse_frame(frame: &[u8], leading: bool) -> Option<ReadFrameMetadata> {
    let mut offset = 0;
    let id = take_field(frame, &mut offset)?;
    let presence = *frame.get(offset)?;
    offset += 1;
    let description = take_field(frame, &mut offset)?;
    let description = match presence {
        0 if description.is_empty() => None,
        1 => Some(description),
        _ => return None,
    };

    let encoding = *frame.get(offset)?;
    offset += 1;
    if encoding > 2 {
        return None;
    }

    let (pair_id, side) = if leading {
        let id = take_field(frame, &mut offset)?;
        let side = *frame.get(offset)?;
        offset += 1;
        if side > 1 {
            return None;
        }
        (Some(id), Some(side))
    } else {
        (None, None)
    };

    (offset == frame.len()).then_some(ReadFrameMetadata {
        id,
        description,
        encoding,
        pair_id,
        side,
    })
}

pub(super) struct CheckedPair {
    raw: RawPair,
    first: ReadFrameMetadata,
    second: Option<ReadFrameMetadata>,
}

impl CheckedPair {
    fn new(raw: RawPair) -> Result<Self, PairCodecError> {
        if raw.r1().sequence().len() != raw.r1().quality().len()
            || raw
                .r2()
                .as_ref()
                .is_some_and(|read| read.sequence().len() != read.quality().len())
        {
            return Err(PairCodecError::InvalidFrame);
        }

        let first = parse_frame(raw.r1().name(), true).ok_or(PairCodecError::InvalidFrame)?;
        let second = raw
            .r2()
            .as_ref()
            .map(|read| parse_frame(read.name(), false).ok_or(PairCodecError::InvalidFrame))
            .transpose()?;

        // A complete pair must lead with the original R1.
        if second.is_some() && first.side != Some(0) {
            return Err(PairCodecError::InvalidFrame);
        }
        Ok(Self { raw, first, second })
    }

    fn view(&self) -> ReadPair<SeqRecordView<'_>, Option<SeqRecordView<'_>>> {
        let first = self.raw.r1();
        let first = SeqRecordView::new(
            &first.name()[self.first.id.clone()],
            first.sequence(),
            first.quality(),
        );

        let second = self
            .raw
            .r2()
            .as_ref()
            .zip(self.second.as_ref())
            .map(|(read, meta)| {
                SeqRecordView::new(
                    &read.name()[meta.id.clone()],
                    read.sequence(),
                    read.quality(),
                )
            });

        match ReadPair::from_optional_mates(Some(first), second) {
            Some(pair) => pair,
            None => unreachable!("a checked pair always has a leading mate"),
        }
    }
}

impl spillover::GetSize for CheckedPair {
    fn get_heap_size(&self) -> usize {
        self.raw
            .r1()
            .get_heap_size()
            .saturating_add(self.raw.r2().as_ref().map_or(0, GetSize::get_heap_size))
    }
}

pub(super) enum PairOrder {
    Ascending,
    Descending,
}

impl PairOrder {
    fn from_descending(descending: bool) -> Self {
        if descending {
            Self::Descending
        } else {
            Self::Ascending
        }
    }
}

impl Compare<CheckedPair> for PairOrder {
    fn compare(&self, a: &CheckedPair, b: &CheckedPair) -> Ordering {
        let order = ORPHAN_PAIR_SEQUENCE_EXACT_ORDER
            .then_by_quality()
            .then_by_name()
            .compare(&a.view(), &b.view());
        match self {
            Self::Ascending => order,
            Self::Descending => order.reverse(),
        }
    }
}

#[derive(Clone, Copy)]
#[cfg(feature = "native-sequence-sort")]
pub(super) struct PairCodec(RawOrphanPairCodec);

#[cfg(feature = "native-sequence-sort")]
impl PairCodec {
    fn new(compression: Compression) -> Self {
        Self(OrphanPairCodec::new(
            DryIceCodec::new().compression(compression),
        ))
    }
}

#[cfg(feature = "native-sequence-sort")]
pub(super) struct PairCursor<R: Read> {
    inner: <RawOrphanPairCodec as Codec>::Cursor<R>,
    current: Option<CheckedPair>,
}

#[cfg(feature = "native-sequence-sort")]
impl<R: Read> CodecCursor for PairCursor<R> {
    type Record = CheckedPair;
    type Error = PairCodecError;
    fn advance(&mut self) -> Result<bool, Self::Error> {
        self.current = None;
        if !self.inner.advance()? {
            return Ok(false);
        }
        let raw = self
            .inner
            .take_owned()?
            .ok_or(PairCodecError::InvalidFrame)?;
        self.current = Some(CheckedPair::new(raw)?);
        Ok(true)
    }

    fn with_current<T>(
        &mut self,
        visit: impl FnOnce(&CheckedPair) -> T,
    ) -> Result<Option<T>, Self::Error> {
        Ok(self.current.as_ref().map(visit))
    }
}

#[cfg(feature = "native-sequence-sort")]
impl<R: Read> TakeOwned for PairCursor<R> {
    type Owned = CheckedPair;
    fn take_owned(&mut self) -> Result<Option<Self::Owned>, Self::Error> {
        Ok(self.current.take())
    }
}

#[cfg(feature = "native-sequence-sort")]
impl Codec for PairCodec {
    type Error = PairCodecError;
    type Cursor<R: Read> = PairCursor<R>;
    fn cursor<R: Read>(&self, source: R) -> Result<Self::Cursor<R>, Self::Error> {
        Ok(PairCursor {
            inner: self.0.cursor(source)?,
            current: None,
        })
    }
}

#[cfg(all(test, feature = "native-sequence-sort"))]
static WRITERS_CREATED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(feature = "native-sequence-sort")]
pub(super) struct PairWriter<W: Write>(<RawOrphanPairCodec as EncodeRun<RawPair>>::Writer<W>);

#[cfg(feature = "native-sequence-sort")]
impl<W: Write> CodecWriter<CheckedPair> for PairWriter<W> {
    type Error = PairCodecError;
    fn write(&mut self, item: &CheckedPair) -> Result<(), Self::Error> {
        self.0.write(&item.raw).map_err(Into::into)
    }

    fn finish(self) -> Result<(), Self::Error> {
        CodecWriter::<RawPair>::finish(self.0).map_err(Into::into)
    }
}

#[cfg(feature = "native-sequence-sort")]
impl EncodeRun<CheckedPair> for PairCodec {
    type Writer<W: Write> = PairWriter<W>;
    fn writer<W: Write>(&self, dest: W) -> Self::Writer<W> {
        #[cfg(test)]
        WRITERS_CREATED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        PairWriter(EncodeRun::<RawPair>::writer(&self.0, dest))
    }
}

#[cfg(all(test, feature = "native-sequence-sort"))]
mod tests {
    use super::*;
    use spillover::{
        merge::{FanIn, MergeConfig},
        sorter::Builder,
    };
    use std::io::Cursor;

    fn field(dst: &mut Vec<u8>, value: &[u8]) {
        dst.extend_from_slice(
            &u32::try_from(value.len())
                .expect("fixture length")
                .to_le_bytes(),
        );
        dst.extend_from_slice(value);
    }

    fn frame(id: &[u8], desc: Option<&[u8]>, pair: Option<(&[u8], u8)>) -> Vec<u8> {
        let mut result = Vec::new();
        field(&mut result, id);
        result.push(u8::from(desc.is_some()));
        field(&mut result, desc.unwrap_or_default());
        result.push(0);
        if let Some((id, side)) = pair {
            field(&mut result, id);
            result.push(side);
        }
        result
    }

    fn row(id: &[u8], desc: Option<&[u8]>, side: u8) -> CheckedPair {
        let name = frame(id, desc, Some((b"normalized", side)));
        let raw = ReadPair::from_optional_mates(Some(SeqRecord::new(name, b"A", b"!")), None)
            .expect("valid paired sort fixture");
        CheckedPair::new(raw).expect("valid paired sort fixture")
    }

    #[test]
    fn rejects_invalid_spill_frame_at_cursor_ingress() {
        let codec = PairCodec::new(Compression::None);
        let raw = ReadPair::from_optional_mates(Some(SeqRecord::new(b"bad", b"A", b"!")), None)
            .expect("valid paired sort fixture");
        let mut bytes = Vec::new();
        let mut writer = EncodeRun::<RawPair>::writer(&codec.0, &mut bytes);
        writer.write(&raw).expect("valid paired sort fixture");
        CodecWriter::<RawPair>::finish(writer).expect("valid paired sort fixture");
        let mut cursor = codec
            .cursor(Cursor::new(bytes))
            .expect("valid paired sort fixture");
        assert!(matches!(
            cursor.advance(),
            Err(PairCodecError::InvalidFrame)
        ));
    }

    #[test]
    fn spill_round_trip_sorts_original_ids_and_keeps_metadata() {
        WRITERS_CREATED.store(0, std::sync::atomic::Ordering::Relaxed);
        let mut config = MergeConfig::default();
        config.max_fan_in = FanIn::new(2).expect("valid paired sort fixture");
        let mut sorter = Builder::new()
            .order(PairOrder::Ascending)
            .codec(PairCodec::new(Compression::Zstd))
            .max_buffer_items(1)
            .merge_config(config)
            .build::<CheckedPair>();
        for (id, desc, side) in [
            (b"z".as_slice(), None, 0),
            (b"aa", Some(b"".as_slice()), 1),
            (b"yyy", Some(b"metadata".as_slice()), 0),
            (b"bbb", None, 1),
            (b"c", None, 0),
        ] {
            sorter
                .push(row(id, desc, side))
                .expect("valid paired sort fixture");
        }
        let rows = sorter
            .finish()
            .expect("valid paired sort fixture")
            .collect::<Result<Vec<_>, _>>()
            .expect("valid paired sort fixture");
        assert!(
            WRITERS_CREATED.load(std::sync::atomic::Ordering::Relaxed) > 5,
            "expected initial and intermediate run writers"
        );
        let ids: Vec<_> = rows
            .iter()
            .map(|r| &r.raw.r1().name()[r.first.id.clone()])
            .collect();
        assert_eq!(ids, vec![b"aa".as_slice(), b"bbb", b"c", b"yyy", b"z"]);
        let first = &rows[0];
        let name = first.raw.r1().name();
        assert_eq!(first.first.side, Some(1));
        assert_eq!(
            &name[first
                .first
                .pair_id
                .clone()
                .expect("valid paired sort fixture")],
            b"normalized"
        );
        assert_eq!(
            &name[first
                .first
                .description
                .clone()
                .expect("valid paired sort fixture")],
            b""
        );
        assert!(rows[1].first.description.is_none());
        assert_eq!(first.first.encoding, 0);
    }

    #[test]
    fn pair_order_reverses_original_id_order() {
        let a = row(b"a", None, 0);
        let z = row(b"z", None, 0);
        assert_eq!(PairOrder::Ascending.compare(&a, &z), Ordering::Less);
        assert_eq!(PairOrder::Descending.compare(&a, &z), Ordering::Greater);
    }

    #[test]
    fn exact_ties_ignore_description_pair_id_and_encoding() {
        let first = row(b"same", Some(b"first"), 0);
        let mut other_name = frame(b"same", Some(b"different"), Some((b"other-pair", 0)));
        let encoding_offset = 4 + b"same".len() + 1 + 4 + b"different".len();
        other_name[encoding_offset] = 2;
        let other = CheckedPair::new(
            ReadPair::from_optional_mates(Some(SeqRecord::new(other_name, b"A", b"!")), None)
                .expect("leading mate"),
        )
        .expect("checked fixture");
        assert_eq!(
            PairOrder::Ascending.compare(&first, &other),
            Ordering::Equal
        );
        assert_eq!(
            PairOrder::Descending.compare(&first, &other),
            Ordering::Equal
        );
    }

    #[test]
    fn rejects_unknown_or_missing_quality_encoding() {
        let mut bytes = frame(b"read", None, None);
        *bytes.last_mut().expect("valid paired sort fixture") = 3;
        assert!(parse_frame(&bytes, false).is_none());
        bytes.pop();
        assert!(parse_frame(&bytes, false).is_none());
        for encoding in 0..=2 {
            let mut bytes = frame(b"read", Some(b""), None);
            *bytes.last_mut().expect("valid paired sort fixture") = encoding;
            let metadata = parse_frame(&bytes, false).expect("valid paired sort fixture");
            assert_eq!(metadata.encoding, encoding);
            assert!(metadata
                .description
                .expect("valid paired sort fixture")
                .is_empty());
        }
    }

    #[test]
    fn complete_pair_round_trip_preserves_per_mate_encoding_and_empty_read() {
        let mut first = frame(b"original/1", None, Some((b"original", 0)));
        let mut second = frame(b"original/2", Some(b""), None);
        // The encoding byte precedes pair metadata in the leading frame.
        let encoding_offset = 4 + b"original/1".len() + 1 + 4;
        first[encoding_offset] = 1;
        *second.last_mut().expect("valid paired sort fixture") = 2;
        let pair = CheckedPair::new(
            ReadPair::from_optional_mates(
                Some(SeqRecord::new(first, b"", b"")),
                Some(SeqRecord::new(second, b"A", b"@")),
            )
            .expect("valid paired sort fixture"),
        )
        .expect("valid paired sort fixture");
        let codec = PairCodec::new(Compression::None);
        let mut bytes = Vec::new();
        let mut writer = codec.writer(&mut bytes);
        writer.write(&pair).expect("valid paired sort fixture");
        writer.finish().expect("valid paired sort fixture");
        let mut cursor = codec
            .cursor(Cursor::new(bytes))
            .expect("valid paired sort fixture");
        assert!(cursor.advance().expect("valid paired sort fixture"));
        let decoded = cursor
            .take_owned()
            .expect("valid paired sort fixture")
            .expect("valid paired sort fixture");
        assert_eq!(decoded.first.encoding, 1);
        assert_eq!(
            decoded
                .second
                .as_ref()
                .expect("valid paired sort fixture")
                .encoding,
            2
        );
        assert!(decoded.first.description.is_none());
        assert!(decoded
            .second
            .as_ref()
            .expect("valid paired sort fixture")
            .description
            .as_ref()
            .expect("valid paired sort fixture")
            .is_empty());
        assert_eq!(decoded.raw.r1().sequence(), []);
        assert!(decoded.raw.r2().is_some());
        assert!(!cursor.advance().expect("valid paired sort fixture"));
    }
}

/// Columnar paired FASTQ transport. Flags are one byte per row and must be 0 or 1.
#[derive(Debug)]
pub struct PairBatch {
    pub pair_id_data: Vec<u8>,
    pub pair_id_offsets: Vec<u32>,
    pub r1_present: Vec<u8>,
    pub r2_present: Vec<u8>,
    pub r1_description_present: Vec<u8>,
    pub r2_description_present: Vec<u8>,
    pub r1_encoding: Vec<u8>,
    pub r2_encoding: Vec<u8>,
    pub r1: crate::fastq::FastqBatch,
    pub r2: crate::fastq::FastqBatch,
}

impl PairBatch {
    fn empty() -> Self {
        Self {
            pair_id_data: Vec::new(),
            pair_id_offsets: vec![0],
            r1_present: Vec::new(),
            r2_present: Vec::new(),
            r1_description_present: Vec::new(),
            r2_description_present: Vec::new(),
            r1_encoding: Vec::new(),
            r2_encoding: Vec::new(),
            r1: crate::fastq::FastqBatch::empty(),
            r2: crate::fastq::FastqBatch::empty(),
        }
    }

    fn validate(&self) -> Result<(), crate::EngineError> {
        let count = self.r1.count as usize;
        let bad = || crate::EngineError::InvalidArgument("invalid paired FASTQ columns".into());
        let expected = count.checked_add(1).ok_or_else(bad)?;
        if self.r2.count != self.r1.count || self.pair_id_offsets.len() != expected {
            return Err(bad());
        }

        let mut cols = vec![(&self.pair_id_data, &self.pair_id_offsets)];
        for mate in [&self.r1, &self.r2] {
            cols.extend([
                (&mate.name_data, &mate.name_offsets),
                (&mate.description_data, &mate.description_offsets),
                (&mate.sequence_data, &mate.sequence_offsets),
                (&mate.quality_data, &mate.quality_offsets),
            ]);
        }
        for (data, offsets) in cols {
            crate::validate_offsets(offsets, data.len())?;
            if offsets.len() != expected
                || offsets.first() != Some(&0)
                || offsets.last().map(|x| *x as usize) != Some(data.len())
            {
                return Err(bad());
            }
        }

        for flags in [
            &self.r1_present,
            &self.r2_present,
            &self.r1_description_present,
            &self.r2_description_present,
        ] {
            if flags.len() != count || flags.iter().any(|&f| f > 1) {
                return Err(bad());
            }
        }
        if self.r1_encoding.len() != count || self.r2_encoding.len() != count {
            return Err(bad());
        }

        let payload = self
            .pair_id_data
            .len()
            .saturating_add(
                [&self.r1, &self.r2]
                    .iter()
                    .map(|m| {
                        m.name_data
                            .len()
                            .saturating_add(m.description_data.len())
                            .saturating_add(m.sequence_data.len())
                            .saturating_add(m.quality_data.len())
                    })
                    .sum::<usize>(),
            )
            .saturating_add(count.saturating_mul(42))
            .saturating_add(36);
        if count > 8192 || (count > 1 && payload > 4 * 1024 * 1024) {
            return Err(bad());
        }

        for i in 0..count {
            if self.r1_present[i] == 0 && self.r2_present[i] == 0 {
                return Err(bad());
            }
            for (mate, present, desc, encoding) in [
                (
                    &self.r1,
                    self.r1_present[i],
                    self.r1_description_present[i],
                    self.r1_encoding[i],
                ),
                (
                    &self.r2,
                    self.r2_present[i],
                    self.r2_description_present[i],
                    self.r2_encoding[i],
                ),
            ] {
                let fields = mate_fields(mate, i);
                if encoding > 2
                    || (present == 0
                        && (desc != 0 || encoding != 0 || fields.iter().any(|f| !f.is_empty())))
                    || (desc == 0 && !fields[1].is_empty())
                    || (present == 1 && fields[2].len() != fields[3].len())
                {
                    return Err(bad());
                }
            }
        }
        Ok(())
    }
}

fn mate_fields(batch: &crate::fastq::FastqBatch, i: usize) -> [&[u8]; 4] {
    [
        (&batch.name_data, &batch.name_offsets),
        (&batch.description_data, &batch.description_offsets),
        (&batch.sequence_data, &batch.sequence_offsets),
        (&batch.quality_data, &batch.quality_offsets),
    ]
    .map(|(d, o)| super::field_at(d, o, i))
}

fn encode_field(dst: &mut Vec<u8>, field: &[u8]) -> Result<(), PairCodecError> {
    let len = u32::try_from(field.len()).map_err(|_| PairCodecError::InvalidFrame)?;
    dst.extend_from_slice(&len.to_le_bytes());
    dst.extend_from_slice(field);
    Ok(())
}

fn encode_read(
    fields: [&[u8]; 4],
    description_present: bool,
    encoding: u8,
    pair: Option<(&[u8], u8)>,
) -> Result<SeqRecord, PairCodecError> {
    let mut name = Vec::new();
    encode_field(&mut name, fields[0])?;
    name.push(u8::from(description_present));
    encode_field(&mut name, fields[1])?;
    name.push(encoding);
    if let Some((id, side)) = pair {
        encode_field(&mut name, id)?;
        name.push(side);
    }
    Ok(SeqRecord::new(name, fields[2], fields[3]))
}

impl CheckedPair {
    fn from_batch(batch: &PairBatch, i: usize) -> Result<Self, PairCodecError> {
        let id = super::field_at(&batch.pair_id_data, &batch.pair_id_offsets, i);
        let (first, desc, enc, side) = if batch.r1_present[i] == 1 {
            (
                &batch.r1,
                batch.r1_description_present[i],
                batch.r1_encoding[i],
                0,
            )
        } else {
            (
                &batch.r2,
                batch.r2_description_present[i],
                batch.r2_encoding[i],
                1,
            )
        };
        let first = encode_read(mate_fields(first, i), desc == 1, enc, Some((id, side)))?;
        let second = if side == 0 && batch.r2_present[i] == 1 {
            Some(encode_read(
                mate_fields(&batch.r2, i),
                batch.r2_description_present[i] == 1,
                batch.r2_encoding[i],
                None,
            )?)
        } else {
            None
        };
        Self::new(
            ReadPair::from_optional_mates(Some(first), second)
                .ok_or(PairCodecError::InvalidFrame)?,
        )
    }

    fn output_bytes(&self) -> usize {
        let size = |read: &SeqRecord, meta: &ReadFrameMetadata| {
            meta.id
                .len()
                .saturating_add(meta.description.as_ref().map_or(0, Range::len))
                .saturating_add(read.sequence().len())
                .saturating_add(read.quality().len())
        };
        42usize
            .saturating_add(self.first.pair_id.as_ref().map_or(0, Range::len))
            .saturating_add(size(self.raw.r1(), &self.first))
            .saturating_add(
                self.raw
                    .r2()
                    .as_ref()
                    .zip(self.second.as_ref())
                    .map_or(0, |(r, m)| size(r, m)),
            )
    }

    fn append_to(&self, batch: &mut PairBatch) -> Result<usize, crate::EngineError> {
        fn fields<'a>(read: &'a SeqRecord, meta: &ReadFrameMetadata) -> [&'a [u8]; 4] {
            let name = read.name();
            [
                &name[meta.id.clone()],
                meta.description.as_ref().map_or(&[], |r| &name[r.clone()]),
                read.sequence(),
                read.quality(),
            ]
        }
        let pair_id =
            &self.raw.r1().name()[self.first.pair_id.clone().expect("checked leading pair ID")];
        let first = fields(self.raw.r1(), &self.first);
        let second = self
            .raw
            .r2()
            .as_ref()
            .zip(self.second.as_ref())
            .map(|(r, m)| (fields(r, m), m));
        let none = [&[][..]; 4];
        let (r1, r2) = if self.first.side == Some(1) {
            (None, Some((first, &self.first)))
        } else {
            (Some((first, &self.first)), second)
        };
        let bytes = pair_id
            .len()
            .saturating_add(first.iter().map(|f| f.len()).sum::<usize>())
            .saturating_add(second.map_or(0, |(f, _)| f.iter().map(|v| v.len()).sum()))
            .saturating_add(42);
        let end = u32::try_from(
            batch
                .pair_id_data
                .len()
                .checked_add(pair_id.len())
                .ok_or_else(pair_lifecycle_error)?,
        )
        .map_err(|_| pair_lifecycle_error())?;
        batch.pair_id_data.extend_from_slice(pair_id);
        batch.pair_id_offsets.push(end);
        for (item, out, present, desc, enc) in [
            (
                r1,
                &mut batch.r1,
                &mut batch.r1_present,
                &mut batch.r1_description_present,
                &mut batch.r1_encoding,
            ),
            (
                r2,
                &mut batch.r2,
                &mut batch.r2_present,
                &mut batch.r2_description_present,
                &mut batch.r2_encoding,
            ),
        ] {
            present.push(u8::from(item.is_some()));
            desc.push(u8::from(item.is_some_and(|(_, m)| m.description.is_some())));
            enc.push(item.map_or(0, |(_, m)| m.encoding));
            out.push_row(item.map_or(none, |(f, _)| f))?;
        }
        Ok(bytes)
    }
}

enum PairCommand {
    Push(Box<PairBatch>),
    Finish,
    Read(usize),
}

#[derive(Default)]
struct PairExchange {
    command: Option<PairCommand>,
    output: Option<PairBatch>,
}

/// Native paired sorter. This initial engine interface uses owned rows; the
/// columnar binding and byte-accounted pager are not yet implemented.
type PairTraversal = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<Option<PairBatch>, crate::EngineError>>>,
>;

pub struct PairedSequenceSorter {
    exchange: std::rc::Rc<std::cell::RefCell<PairExchange>>,
    traversal: Option<PairTraversal>,
    phase: u8,
}

impl PairedSequenceSorter {
    /// Create a stock in-memory sorter.
    pub fn memory(descending: bool) -> Self {
        Self::create(descending, None)
    }

    /// Create a native external sorter with a measured byte budget and scratch directory.
    #[cfg(feature = "native-sequence-sort")]
    pub fn external(descending: bool, spill: SpillOptions) -> Self {
        Self::create(descending, Some(spill))
    }

    fn create(descending: bool, external: Option<SpillOptions>) -> Self {
        let exchange = std::rc::Rc::new(std::cell::RefCell::new(PairExchange::default()));
        let traversal = Box::pin(pair_traversal(exchange.clone(), descending, external));
        Self {
            exchange,
            traversal: Some(traversal),
            phase: 0,
        }
    }

    /// Admit associated input rows.
    ///
    /// # Errors
    /// A row is invalid, a spill fails, or input has finished.
    pub fn push_batch(&mut self, rows: PairBatch) -> Result<(), crate::EngineError> {
        if self.phase != 0 {
            return Err(pair_lifecycle_error());
        }
        rows.validate()?;
        self.advance(PairCommand::Push(Box::new(rows))).map(|_| ())
    }

    /// Complete ingestion and prepare sorted output.
    ///
    /// # Errors
    /// A spill fails or input has already finished.
    pub fn finish_input(&mut self) -> Result<(), crate::EngineError> {
        if self.phase != 0 {
            return Err(pair_lifecycle_error());
        }
        self.advance(PairCommand::Finish)?;
        self.phase = 1;
        Ok(())
    }

    /// Read at most `max_records` rows.
    ///
    /// # Errors
    /// The limit or lifecycle is invalid, or a run cannot be read.
    pub fn read_batch(
        &mut self,
        max_records: usize,
    ) -> Result<Option<PairBatch>, crate::EngineError> {
        if max_records == 0 {
            return Err(pair_lifecycle_error());
        }
        if self.phase == 2 {
            return Ok(None);
        }
        if self.phase != 1 {
            return Err(pair_lifecycle_error());
        }
        self.advance(PairCommand::Read(max_records.min(8192)))
    }

    /// Release runs and any unread output.
    pub fn close(&mut self) {
        self.traversal = None;
        self.phase = 3;
    }

    fn advance(&mut self, command: PairCommand) -> Result<Option<PairBatch>, crate::EngineError> {
        let traversal = self.traversal.as_mut().ok_or_else(pair_lifecycle_error)?;
        self.exchange.borrow_mut().command = Some(command);
        match traversal
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Pending => Ok(self.exchange.borrow_mut().output.take()),
            Poll::Ready(result) => {
                self.traversal = None;
                self.phase = if result.is_ok() { 2 } else { 3 };
                result
            }
        }
    }
}

fn pair_lifecycle_error() -> crate::EngineError {
    crate::EngineError::InvalidArgument(
        "paired sequence sort: invalid lifecycle transition or limit".into(),
    )
}

async fn receive(exchange: &std::rc::Rc<std::cell::RefCell<PairExchange>>) -> PairCommand {
    std::future::poll_fn(|_| match exchange.borrow_mut().command.take() {
        Some(command) => std::task::Poll::Ready(command),
        None => std::task::Poll::Pending,
    })
    .await
}

async fn ingest(
    exchange: &std::rc::Rc<std::cell::RefCell<PairExchange>>,
    mut push: impl FnMut(CheckedPair) -> Result<(), crate::EngineError>,
) -> Result<(), crate::EngineError> {
    loop {
        match receive(exchange).await {
            PairCommand::Push(batch) => {
                for i in 0..batch.r1.count as usize {
                    push(CheckedPair::from_batch(&batch, i).map_err(super::sort_error)?)?;
                }
            }
            PairCommand::Finish => return Ok(()),
            PairCommand::Read(_) => return Err(pair_lifecycle_error()),
        }
    }
}

async fn drain(
    exchange: &std::rc::Rc<std::cell::RefCell<PairExchange>>,
    records: impl Iterator<Item = Result<CheckedPair, crate::EngineError>>,
) -> Result<Option<PairBatch>, crate::EngineError> {
    let mut output = records.peekable();
    loop {
        let PairCommand::Read(limit) = receive(exchange).await else {
            return Err(pair_lifecycle_error());
        };
        let mut batch = PairBatch::empty();
        let mut bytes = 36usize;
        while (batch.r1.count as usize) < limit {
            if batch.r1.count != 0 {
                if let Some(Ok(row)) = output.peek() {
                    if bytes.saturating_add(row.output_bytes()) > 4 * 1024 * 1024 {
                        break;
                    }
                }
            }
            // A single oversized record is returned alone, matching the scalar pager.
            let Some(row) = output.next() else {
                return Ok((batch.r1.count != 0).then_some(batch));
            };
            bytes = bytes.saturating_add(row?.append_to(&mut batch)?);
            if bytes >= 4 * 1024 * 1024 {
                break;
            }
        }
        if output.peek().is_none() {
            return Ok(Some(batch));
        }
        exchange.borrow_mut().output = Some(batch);
    }
}

async fn pair_traversal(
    exchange: std::rc::Rc<std::cell::RefCell<PairExchange>>,
    descending: bool,
    external: Option<SpillOptions>,
) -> Result<Option<PairBatch>, crate::EngineError> {
    #[cfg(feature = "native-sequence-sort")]
    if let Some(spill) = external {
        let mut merge = spillover::merge::MergeConfig::default();
        merge.temp_dir = spill.temp_dir;
        let mut sorter = spillover::sorter::Builder::new()
            .order(PairOrder::from_descending(descending))
            .codec(PairCodec::new(spill.compression))
            .memory_budget(spill.memory_budget)
            .merge_config(merge)
            .build::<CheckedPair>();
        ingest(&exchange, |row| sorter.push(row).map_err(super::sort_error)).await?;
        let output = sorter.finish().map_err(super::sort_error)?;
        return drain(&exchange, output.map(|row| row.map_err(super::sort_error))).await;
    }
    #[cfg(not(feature = "native-sequence-sort"))]
    let _ = external;
    let mut sorter = spillover::InMemoryBuilder::new()
        .sort_by(PairOrder::from_descending(descending))
        .build::<CheckedPair>();
    ingest(&exchange, |row| sorter.push(row).map_err(super::sort_error)).await?;
    drain(
        &exchange,
        sorter.finish().map(|row| row.map_err(super::sort_error)),
    )
    .await
}

#[cfg(test)]
mod engine_roundtrip {
    use super::*;

    fn fixture() -> PairBatch {
        let mut b = PairBatch::empty();
        for (id, left, right, enc) in [(b"z".as_slice(), true, false, 1), (b"a", false, true, 2)] {
            b.pair_id_data.extend_from_slice(id);
            b.pair_id_offsets
                .push(u32::try_from(b.pair_id_data.len()).expect("fixture"));
            b.r1_present.push(u8::from(left));
            b.r2_present.push(u8::from(right));
            b.r1_description_present.push(0);
            b.r2_description_present.push(u8::from(right));
            b.r1_encoding.push(if left { enc } else { 0 });
            b.r2_encoding.push(if right { enc } else { 0 });
            b.r1.push_row(if left {
                [id, b"", b"A", b"!"]
            } else {
                [&[]; 4]
            })
            .expect("fixture");
            b.r2.push_row(if right {
                [id, b"", b"A", b"!"]
            } else {
                [&[]; 4]
            })
            .expect("fixture");
        }
        b
    }

    fn exercise(mut sorter: PairedSequenceSorter) {
        sorter.push_batch(fixture()).expect("push");
        sorter.finish_input().expect("finish");
        let first = sorter.read_batch(1).expect("read").expect("row");
        assert_eq!(first.pair_id_data, b"a");
        assert_eq!(first.r2_present, [1]);
        assert_eq!(first.r1_present, [0]);
        assert_eq!(first.r2_description_present, [1]);
        assert_eq!(first.r2_encoding, [2]);
        let second = sorter.read_batch(1).expect("read").expect("row");
        assert_eq!(second.pair_id_data, b"z");
        assert_eq!(second.r1_encoding, [1]);
        assert!(sorter.read_batch(1).expect("EOF").is_none());
        sorter.close();
    }

    #[test]
    fn memory_lifecycle() {
        exercise(PairedSequenceSorter::memory(false));
    }

    #[test]
    #[cfg(feature = "native-sequence-sort")]
    fn external_lifecycle() {
        let spill = SpillOptions::parse(Some(1), None, None).expect("valid spill settings");
        exercise(PairedSequenceSorter::external(false, spill));
    }

    #[test]
    fn rejects_malformed_columns_and_oversized_batch() {
        let mut b = fixture();
        b.r1_present[0] = 2;
        assert!(PairedSequenceSorter::memory(false).push_batch(b).is_err());
        let mut b = fixture();
        b.r1_description_present[1] = 1;
        assert!(PairedSequenceSorter::memory(false).push_batch(b).is_err());
        let mut b = fixture();
        b.r1.name_offsets[0] = 1;
        assert!(PairedSequenceSorter::memory(false).push_batch(b).is_err());
        let mut b = fixture();
        b.r1.name_data.extend(vec![0; 4 * 1024 * 1024]);
        b.r1.name_offsets[2] = u32::try_from(b.r1.name_data.len()).expect("size");
        assert!(PairedSequenceSorter::memory(false).push_batch(b).is_err());
    }

    #[test]
    fn bounded_output_keeps_large_rows_separate() {
        let single = |id: u8| {
            let mut b = PairBatch::empty();
            b.pair_id_data.push(id);
            b.pair_id_offsets.push(1);
            b.r1_present.push(1);
            b.r2_present.push(0);
            b.r1_description_present.push(0);
            b.r2_description_present.push(0);
            b.r1_encoding.push(0);
            b.r2_encoding.push(0);
            let seq = vec![b'A'; 1_100_000];
            let qual = vec![b'!'; seq.len()];
            b.r1.push_row([&[id], &[], &seq, &qual]).expect("fixture");
            b.r2.push_row([&[]; 4]).expect("fixture");
            b
        };
        let mut sorter = PairedSequenceSorter::memory(false);
        sorter.push_batch(single(b'a')).expect("first input");
        sorter.push_batch(single(b'b')).expect("second input");
        sorter.finish_input().expect("finish");
        assert_eq!(
            sorter
                .read_batch(10)
                .expect("first output")
                .expect("first")
                .r1
                .count,
            1
        );
        assert_eq!(
            sorter
                .read_batch(10)
                .expect("second output")
                .expect("second")
                .r1
                .count,
            1
        );
        assert!(sorter.read_batch(10).expect("eof").is_none());
        sorter.close();
    }
}
