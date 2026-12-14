//! FASTQ batch reader backed by noodles.
//!
//! Provides a stateful reader that owns a noodles FASTQ reader and
//! returns batches of parsed records in a struct-of-arrays layout.
//! Handles gzip-compressed input transparently via flate2.

use std::{
    fs::File,
    io::{BufReader, BufWriter, Cursor, Read, Seek, Write},
};

use flate2::{read::GzDecoder, write::GzEncoder};
use noodles_fastq as fastq;

use crate::{validate_packed_offsets, EngineError, MAX_PACKED_RECORDS};

const MAX_BATCH_TARGET_BYTES: u64 = (1 << 53) - 1;
const ROW_OFFSET_BYTES: u64 = 4 * size_of::<u32>() as u64;

/// Check a packed FASTQ batch count before narrowing it to u32.
///
/// # Errors
///
/// Returns `EngineError::InvalidArgument` for a non-integral or out-of-range count.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn checked_batch_count(count: f64) -> Result<u32, EngineError> {
    if !(0.0..=f64::from(MAX_PACKED_RECORDS)).contains(&count) || count.fract() != 0.0 {
        return Err(EngineError::InvalidArgument(
            "invalid FASTQ batch count".into(),
        ));
    }
    Ok(count as u32)
}

/// Check JavaScript numeric batch limits before narrowing to engine types.
///
/// # Errors
///
/// Returns `EngineError::InvalidArgument` for non-integral or out-of-range limits.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss
)]
pub fn checked_batch_limits(
    max_records: f64,
    target_bytes: f64,
) -> Result<(u32, u64), EngineError> {
    let Ok(max_records @ 1..) = checked_batch_count(max_records) else {
        return Err(invalid_record_limit());
    };
    if !(1.0..=MAX_BATCH_TARGET_BYTES as f64).contains(&target_bytes) || target_bytes.fract() != 0.0
    {
        return Err(invalid_byte_target());
    }

    Ok((max_records, target_bytes as u64))
}

fn invalid_record_limit() -> EngineError {
    EngineError::InvalidArgument(format!(
        "FASTQ maxRecords must be an integer between 1 and {MAX_PACKED_RECORDS}"
    ))
}

fn invalid_byte_target() -> EngineError {
    EngineError::InvalidArgument(format!(
        "FASTQ targetBytes must be an integer between 1 and {MAX_BATCH_TARGET_BYTES}"
    ))
}

/// A batch of parsed FASTQ records in struct-of-arrays layout.
#[derive(Debug)]
pub struct FastqBatch {
    pub count: u32,

    pub name_data: Vec<u8>,
    pub name_offsets: Vec<u32>,

    pub description_data: Vec<u8>,
    pub description_offsets: Vec<u32>,

    pub sequence_data: Vec<u8>,
    pub sequence_offsets: Vec<u32>,

    pub quality_data: Vec<u8>,
    pub quality_offsets: Vec<u32>,
}

impl FastqBatch {
    /// An empty batch with the initial offset of every column initialized.
    #[must_use]
    pub fn empty() -> Self {
        Self {
            count: 0,
            name_data: Vec::new(),
            name_offsets: vec![0],
            description_data: Vec::new(),
            description_offsets: vec![0],
            sequence_data: Vec::new(),
            sequence_offsets: vec![0],
            quality_data: Vec::new(),
            quality_offsets: vec![0],
        }
    }

    fn column_ends(&self, lengths: [usize; 4]) -> Option<[u32; 4]> {
        let starts = [
            self.name_data.len(),
            self.description_data.len(),
            self.sequence_data.len(),
            self.quality_data.len(),
        ];
        let mut ends = [0; 4];
        for ((end, start), length) in ends.iter_mut().zip(starts).zip(lengths) {
            *end = u32::try_from(start.checked_add(length)?).ok()?;
        }
        Some(ends)
    }

    /// Append ID, description, sequence, and quality to the packed columns.
    ///
    /// # Errors
    /// An offset or the record count would exceed the batch representation.
    pub fn push_row(&mut self, fields: [&[u8]; 4]) -> Result<(), EngineError> {
        let too_large =
            || EngineError::InvalidArgument("FASTQ batch exceeds packed column bounds".into());
        if self.count >= MAX_PACKED_RECORDS {
            return Err(too_large());
        }
        let count = self.count + 1;
        let offset_count = usize::try_from(count + 1).map_err(|_| too_large())?;
        std::alloc::Layout::array::<u32>(offset_count).map_err(|_| too_large())?;
        let ends = self
            .column_ends(fields.map(<[u8]>::len))
            .ok_or_else(too_large)?;
        let mut columns = [
            (&mut self.name_data, &mut self.name_offsets),
            (&mut self.description_data, &mut self.description_offsets),
            (&mut self.sequence_data, &mut self.sequence_offsets),
            (&mut self.quality_data, &mut self.quality_offsets),
        ];
        for ((data, offsets), field) in columns.iter_mut().zip(fields) {
            data.try_reserve(field.len()).map_err(|_| too_large())?;
            offsets.try_reserve(1).map_err(|_| too_large())?;
        }
        for (((data, offsets), field), end) in columns.into_iter().zip(fields).zip(ends) {
            data.extend_from_slice(field);
            offsets.push(end);
        }
        self.count = count;
        Ok(())
    }
}

/// Packed FASTQ columns borrowed for a synchronous write.
///
/// Each column pairs its data bytes with its offsets.
pub struct FastqBatchRef<'a> {
    pub count: u32,
    pub name: (&'a [u8], &'a [u32]),
    pub description: (&'a [u8], &'a [u32]),
    pub sequence: (&'a [u8], &'a [u32]),
    pub quality: (&'a [u8], &'a [u32]),
}

impl FastqBatchRef<'_> {
    fn validate(&self) -> Result<usize, EngineError> {
        let offset_count = self
            .count
            .checked_add(1)
            .and_then(|count| usize::try_from(count).ok())
            .ok_or_else(|| {
                EngineError::InvalidArgument("FASTQ batch count exceeds packed bounds".into())
            })?;
        let columns = [
            ("name", self.name),
            ("description", self.description),
            ("sequence", self.sequence),
            ("quality", self.quality),
        ];
        for (column, (data, offsets)) in columns {
            if offsets.len() != offset_count {
                return Err(EngineError::InvalidOffsets(format!(
                    "FASTQ {column}: expected {offset_count} offsets, got {}",
                    offsets.len()
                )));
            }
            validate_packed_offsets(offsets, data.len(), column)?;
        }

        // Both columns start at zero, so equal cumulative offsets imply equal row lengths.
        let (_, sequence_offsets) = self.sequence;
        let (_, quality_offsets) = self.quality;
        if let Some(row) = sequence_offsets[1..]
            .iter()
            .zip(&quality_offsets[1..])
            .position(|(sequence, quality)| sequence != quality)
        {
            return Err(EngineError::InvalidArgument(format!(
                "FASTQ batch row {row}: sequence and quality lengths differ"
            )));
        }
        Ok(offset_count - 1)
    }
}

enum ReaderInner {
    Plain(fastq::io::Reader<BufReader<File>>),
    Gzip(fastq::io::Reader<BufReader<GzDecoder<File>>>),
    PlainBytes(fastq::io::Reader<BufReader<Cursor<Vec<u8>>>>),
    GzipBytes(fastq::io::Reader<BufReader<GzDecoder<Cursor<Vec<u8>>>>>),
}

/// Stateful FASTQ file reader.
///
/// Wraps a noodles FASTQ reader with optional gzip decompression.
/// Records are read lazily via `read_batch`.
pub struct FastqReader {
    inner: ReaderInner,
    record_buf: fastq::Record,
    // The decoded record in record_buf belongs to the next batch.
    pending: bool,
}

impl FastqReader {
    /// Open a FASTQ file by path.
    ///
    /// Gzip compression is detected from the first two bytes (gzip magic).
    ///
    /// # Errors
    ///
    /// Returns `EngineError::Io` if the file cannot be opened or read.
    pub fn open_from_path(path: &str) -> Result<Self, EngineError> {
        let mut file =
            File::open(path).map_err(|e| EngineError::io(format!("failed to open '{path}'"), e))?;

        let mut magic = [0u8; 2];
        let n = file
            .read(&mut magic)
            .map_err(|e| EngineError::io(format!("failed to read from '{path}'"), e))?;

        file.seek(std::io::SeekFrom::Start(0))
            .map_err(|e| EngineError::io(format!("failed to seek in '{path}'"), e))?;

        let is_gzip = n >= 2 && magic[0] == 0x1f && magic[1] == 0x8b;

        let inner = if is_gzip {
            ReaderInner::Gzip(fastq::io::Reader::new(BufReader::new(GzDecoder::new(file))))
        } else {
            ReaderInner::Plain(fastq::io::Reader::new(BufReader::new(file)))
        };

        Ok(Self {
            inner,
            record_buf: fastq::Record::default(),
            pending: false,
        })
    }

    /// Open a FASTQ dataset from an in-memory buffer.
    ///
    /// Gzip compression is detected from the first two bytes.
    ///
    /// # Errors
    ///
    /// Returns `EngineError::Io` if the buffer cannot be parsed.
    pub fn open_from_bytes(bytes: Vec<u8>) -> Result<Self, EngineError> {
        let is_gzip = bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b;

        let inner = if is_gzip {
            ReaderInner::GzipBytes(fastq::io::Reader::new(BufReader::new(GzDecoder::new(
                Cursor::new(bytes),
            ))))
        } else {
            ReaderInner::PlainBytes(fastq::io::Reader::new(BufReader::new(Cursor::new(bytes))))
        };

        Ok(Self {
            inner,
            record_buf: fastq::Record::default(),
            pending: false,
        })
    }

    /// Read the next batch of FASTQ records.
    ///
    /// Returns at most `max_records` records, or `None` at EOF.
    /// A single record may exceed the soft `target_bytes` limit.
    ///
    /// # Errors
    ///
    /// Returns an error for invalid limits, unrepresentable batches, or read failures.
    pub fn read_batch(
        &mut self,
        max_records: u32,
        target_bytes: u64,
    ) -> Result<Option<FastqBatch>, EngineError> {
        if !(1..=MAX_PACKED_RECORDS).contains(&max_records) {
            return Err(invalid_record_limit());
        }
        if !(1..=MAX_BATCH_TARGET_BYTES).contains(&target_bytes) {
            return Err(invalid_byte_target());
        }

        let mut batch = FastqBatch::empty();
        // Every batch begins with one zero offset in each of the four columns.
        let mut batch_bytes = ROW_OFFSET_BYTES;
        while batch.count < max_records {
            if !self.pending && self.read_one_record()? == 0 {
                break;
            }

            let record = &self.record_buf;
            let seq = record.sequence();
            let qual = record.quality_scores();
            let def = record.definition();
            if seq.len() != qual.len() {
                let name = String::from_utf8_lossy(def.name());
                return Err(EngineError::InvalidArgument(format!(
                    "FASTQ record '{name}': sequence length ({}) != quality length ({})",
                    seq.len(),
                    qual.len()
                )));
            }

            let fields = [def.name(), def.description(), seq, qual];
            let next_bytes = batch_bytes
                .checked_add(ROW_OFFSET_BYTES)
                .and_then(|offset_bytes| {
                    fields.iter().try_fold(offset_bytes, |bytes, field| {
                        bytes.checked_add(u64::try_from(field.len()).ok()?)
                    })
                })
                .ok_or_else(|| {
                    EngineError::InvalidArgument("FASTQ batch byte count overflow".into())
                })?;
            // The aggregate target can exceed u32, but no individual column can.
            let column_full = next_bytes > u64::from(u32::MAX)
                && batch.column_ends(fields.map(<[u8]>::len)).is_none();
            if batch.count != 0 && (next_bytes > target_bytes || column_full) {
                self.pending = true;
                break;
            }

            batch.push_row(fields)?;
            self.pending = false;
            batch_bytes = next_bytes;
            if batch_bytes >= target_bytes {
                break;
            }
        }

        Ok((batch.count > 0).then_some(batch))
    }

    fn read_one_record(&mut self) -> Result<usize, EngineError> {
        let result = match &mut self.inner {
            ReaderInner::Plain(r) => r.read_record(&mut self.record_buf),
            ReaderInner::Gzip(r) => r.read_record(&mut self.record_buf),
            ReaderInner::PlainBytes(r) => r.read_record(&mut self.record_buf),
            ReaderInner::GzipBytes(r) => r.read_record(&mut self.record_buf),
        };
        result.map_err(|e| EngineError::io("FASTQ read error", e))
    }
}

enum WriterInner {
    PlainFile(BufWriter<File>),
    GzipFile(GzEncoder<BufWriter<File>>),
    PlainBytes(Vec<u8>),
    GzipBytes(GzEncoder<Vec<u8>>),
}

/// Stateful FASTQ batch writer.
///
/// Accepts batches of records in the same struct-of-arrays layout that
/// `FastqReader` produces. Optionally gzip-compresses the output.
/// Call `finish()` to flush and close — for bytes mode this returns
/// the accumulated output.
pub struct FastqWriter {
    inner: WriterInner,
}

impl FastqWriter {
    /// Open a writer to a file path.
    ///
    /// If `compress` is true, output is gzip-compressed.
    ///
    /// # Errors
    ///
    /// Returns `EngineError::Io` if the file cannot be created.
    pub fn open_to_path(path: &str, compress: bool) -> Result<Self, EngineError> {
        let file = File::create(path)
            .map_err(|e| EngineError::io(format!("failed to create '{path}'"), e))?;
        let buf = BufWriter::new(file);

        let inner = if compress {
            WriterInner::GzipFile(GzEncoder::new(buf, flate2::Compression::default()))
        } else {
            WriterInner::PlainFile(buf)
        };

        Ok(Self { inner })
    }

    /// Open a writer to an in-memory buffer.
    ///
    /// If `compress` is true, output is gzip-compressed.
    pub fn open_to_bytes(compress: bool) -> Self {
        let inner = if compress {
            WriterInner::GzipBytes(GzEncoder::new(Vec::new(), flate2::Compression::default()))
        } else {
            WriterInner::PlainBytes(Vec::new())
        };

        Self { inner }
    }

    /// Write a batch of FASTQ records.
    ///
    /// Records are formatted as standard 4-line FASTQ:
    /// `@name description\nsequence\n+\nquality\n`
    ///
    /// # Errors
    ///
    /// Returns an error if the packed columns are malformed or writing fails.
    pub fn write_batch(&mut self, batch: &FastqBatch) -> Result<(), EngineError> {
        self.write_batch_ref(&FastqBatchRef {
            count: batch.count,
            name: (&batch.name_data, &batch.name_offsets),
            description: (&batch.description_data, &batch.description_offsets),
            sequence: (&batch.sequence_data, &batch.sequence_offsets),
            quality: (&batch.quality_data, &batch.quality_offsets),
        })
    }

    /// Write already-packed columns without taking ownership of them.
    ///
    /// # Errors
    ///
    /// Returns an error if the packed columns are malformed or writing fails.
    pub fn write_batch_ref(&mut self, batch: &FastqBatchRef<'_>) -> Result<(), EngineError> {
        let count = batch.validate()?;
        let map_err = |e: std::io::Error| EngineError::io("FASTQ write error", e);

        let w = self.writer();
        let columns = [batch.name, batch.description, batch.sequence, batch.quality];
        for i in 0..count {
            let [name, desc, seq, qual] =
                columns.map(|(data, offsets)| &data[offsets[i] as usize..offsets[i + 1] as usize]);

            w.write_all(b"@").map_err(map_err)?;
            w.write_all(name).map_err(map_err)?;
            if !desc.is_empty() {
                w.write_all(b" ").map_err(map_err)?;
                w.write_all(desc).map_err(map_err)?;
            }
            w.write_all(b"\n").map_err(map_err)?;
            w.write_all(seq).map_err(map_err)?;
            w.write_all(b"\n+\n").map_err(map_err)?;
            w.write_all(qual).map_err(map_err)?;
            w.write_all(b"\n").map_err(map_err)?;
        }

        Ok(())
    }

    /// Flush and close the writer.
    ///
    /// For file mode, returns `None`. For bytes mode, returns the
    /// accumulated output bytes.
    ///
    /// # Errors
    ///
    /// Returns `EngineError::Io` if flushing fails.
    pub fn finish(self) -> Result<Option<Vec<u8>>, EngineError> {
        match self.inner {
            WriterInner::PlainFile(mut w) => {
                w.flush().map_err(|e| EngineError::io("flush error", e))?;
                Ok(None)
            }
            WriterInner::GzipFile(w) => {
                let mut file_writer = w
                    .finish()
                    .map_err(|e| EngineError::io("gzip finish error", e))?;
                file_writer
                    .flush()
                    .map_err(|e| EngineError::io("flush error", e))?;
                Ok(None)
            }
            WriterInner::PlainBytes(v) => Ok(Some(v)),
            WriterInner::GzipBytes(w) => {
                let bytes = w
                    .finish()
                    .map_err(|e| EngineError::io("gzip finish error", e))?;
                Ok(Some(bytes))
            }
        }
    }

    fn writer(&mut self) -> &mut dyn std::io::Write {
        match &mut self.inner {
            WriterInner::PlainFile(w) => w,
            WriterInner::GzipFile(w) => w,
            WriterInner::PlainBytes(w) => w,
            WriterInner::GzipBytes(w) => w,
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    #[cfg(not(target_arch = "wasm32"))]
    fn finishing_gzip_file_reports_compression_and_buffer_flush_failures() {
        // A 4 KiB buffer can hold the gzip output until flush; a zero-capacity buffer cannot.
        for (capacity, expected_context) in [(0, "gzip finish error"), (4096, "flush error")] {
            let file = File::open(std::env::current_exe().unwrap()).unwrap();
            let buffer = BufWriter::with_capacity(capacity, file);
            let writer = FastqWriter {
                inner: WriterInner::GzipFile(GzEncoder::new(
                    buffer,
                    flate2::Compression::default(),
                )),
            };

            let error = writer.finish().unwrap_err();
            let EngineError::Io { context, source } = error else {
                panic!("expected I/O failure: {error}");
            };
            assert_eq!(context, expected_context);
            assert!(source.raw_os_error().is_some());
        }
    }

    #[test]
    fn writer_rejects_malformed_batches_before_writing_any_rows() {
        let mut batch = FastqBatch::empty();
        batch.push_row([b"a", b"", b"x", b"!"]).unwrap();
        batch.push_row([b"b", b"", b"yz", b"!!"]).unwrap();
        let mut writer = FastqWriter::open_to_bytes(false);

        for offsets in [vec![0, 1], vec![1, 1, 2], vec![0, 1, 1], vec![0, 3, 2]] {
            batch.name_offsets = offsets;
            assert!(matches!(
                writer.write_batch(&batch),
                Err(EngineError::InvalidOffsets(_))
            ));
        }
        batch.name_offsets = vec![0, 1, 2];
        batch.quality_offsets = vec![0, 1, 3];
        batch.quality_data.pop();
        assert!(matches!(
            writer.write_batch(&batch),
            Err(EngineError::InvalidOffsets(_))
        ));

        batch.quality_offsets[2] = 2;
        assert!(matches!(
            writer.write_batch(&batch),
            Err(EngineError::InvalidArgument(_))
        ));
        assert_eq!(writer.finish().unwrap().unwrap(), b"");
    }

    #[test]
    fn complete_records_parse_without_error() {
        let input = b"@read1\nATCG\n+\nIIII\n@read2\nGCTA\n+\nJJJJ\n";
        let mut reader = FastqReader::open_from_bytes(input.to_vec()).unwrap();
        let batch = reader.read_batch(100, 8192).unwrap().unwrap();
        assert_eq!(batch.count, 2);
        assert!(reader.read_batch(100, 8192).unwrap().is_none());
    }

    #[test]
    fn aggregate_bytes_can_exceed_u32_but_each_column_must_fit() {
        let mut batch = FastqBatch::empty();
        batch.push_row([b"a", b"", b"x", b"!"]).unwrap();
        let max = usize::try_from(u32::MAX).unwrap();
        let ends = batch.column_ends([0, 0, max - 1, max - 1]);
        assert_eq!(ends, Some([1, 0, u32::MAX, u32::MAX]));
        assert_eq!(batch.column_ends([max, 0, 0, 0]), None);
        assert_eq!(batch.column_ends([0, 0, usize::MAX, 0]), None);
    }

    #[test]
    fn numeric_limits_are_validated_before_narrowing() {
        assert_eq!(checked_batch_count(0.0).unwrap(), 0);
        assert_eq!(checked_batch_count(4_294_967_294.0).unwrap(), u32::MAX - 1);
        assert_eq!(checked_batch_limits(1.0, 1.0).unwrap(), (1, 1));
        assert_eq!(
            checked_batch_limits(4_294_967_294.0, 9_007_199_254_740_991.0).unwrap(),
            (4_294_967_294, 9_007_199_254_740_991)
        );
        for value in [0.0, -1.0, 1.5, f64::NAN, f64::INFINITY] {
            assert!(matches!(
                checked_batch_limits(value, 1.0),
                Err(EngineError::InvalidArgument(_))
            ));
            assert!(matches!(
                checked_batch_limits(1.0, value),
                Err(EngineError::InvalidArgument(_))
            ));
        }
        assert!(checked_batch_limits(4_294_967_295.0, 1.0).is_err());
        assert!(checked_batch_limits(1.0, 9_007_199_254_740_992.0).is_err());
        for value in [-1.0, 1.5, f64::NAN, f64::INFINITY, 4_294_967_295.0] {
            assert!(matches!(
                checked_batch_count(value),
                Err(EngineError::InvalidArgument(_))
            ));
        }
    }

    #[test]
    fn count_limit_and_exact_byte_target_leave_the_following_record_for_the_next_pull() {
        let input = b"@a\nx\n+\n!\n@b\ny\n+\n!\n@c\nz\n+\n!\n@d\nw\n+\n!\n";
        let mut reader = FastqReader::open_from_bytes(input.to_vec()).unwrap();
        let first = reader
            .read_batch(1, MAX_BATCH_TARGET_BYTES)
            .unwrap()
            .unwrap();
        // The two next records fit in 6 data bytes + 3 offsets * 4 columns * 4 bytes.
        let second = reader.read_batch(10, 54).unwrap().unwrap();
        let third = reader.read_batch(10, 54).unwrap().unwrap();

        assert_eq!(first.name_data, b"a");
        assert_eq!(second.count, 2);
        assert_eq!(second.name_data, b"bc");
        assert_eq!(third.name_data, b"d");
        assert!(reader.read_batch(10, 54).unwrap().is_none());
    }

    #[test]
    fn gzip_bytes_round_trip_owned_packed_columns() {
        let mut batch = FastqBatch::empty();
        batch.push_row([b"id", b"description", b"x", b"!"]).unwrap();
        let mut writer = FastqWriter::open_to_bytes(true);
        writer.write_batch(&batch).unwrap();
        let bytes = writer.finish().unwrap().unwrap();
        let mut reader = FastqReader::open_from_bytes(bytes).unwrap();
        let decoded = reader.read_batch(10, 8192).unwrap().unwrap();

        assert_eq!(decoded.count, 1);
        assert_eq!(decoded.name_data, b"id");
        assert_eq!(decoded.description_data, b"description");
        assert_eq!(decoded.sequence_data, b"x");
        assert_eq!(decoded.quality_data, b"!");
        assert!(reader.read_batch(10, 8192).unwrap().is_none());
    }

    #[test]
    fn truncated_record_with_missing_quality_is_caught() {
        // Noodles parses the truncated record with empty quality.
        // Our validation catches the sequence/quality length mismatch.
        let input = b"@read1\nATCG\n+\nIIII\n@truncated\nATCG\n+\n";
        let mut reader = FastqReader::open_from_bytes(input.to_vec()).unwrap();
        let result = reader.read_batch(100, 8192);
        assert!(
            result.is_err(),
            "should error on truncated record with mismatched lengths"
        );
        let err = result.unwrap_err().to_string();
        assert!(
            err.contains("sequence length"),
            "error should mention length mismatch: {err}"
        );
    }

    #[test]
    fn sequence_quality_length_mismatch_is_caught() {
        let input = b"@mismatch\nATCGATCG\n+\nIII\n";
        let mut reader = FastqReader::open_from_bytes(input.to_vec()).unwrap();
        let result = reader.read_batch(100, 8192);
        assert!(result.is_err(), "should error on length mismatch");
    }

    #[test]
    fn empty_input_returns_none() {
        let mut reader = FastqReader::open_from_bytes(Vec::new()).unwrap();
        assert!(reader.read_batch(100, 8192).unwrap().is_none());
    }

    #[test]
    fn soft_target_preserves_pending_oversized_record_and_owned_columns() {
        let input = "@a é\nx\n+\n!\n@oversized\n12345678\n+\n!!!!!!!!\n@z\n\n+\n\n";
        let mut reader = FastqReader::open_from_bytes(input.as_bytes().to_vec()).unwrap();

        // 5 data bytes + 32 offset bytes fit, but the decoded second row does not.
        let first = reader.read_batch(10, 40).unwrap().unwrap();
        let second = reader.read_batch(10, 37).unwrap().unwrap();
        let third = reader.read_batch(u32::MAX - 1, 37).unwrap().unwrap();
        assert!(reader.read_batch(10, 37).unwrap().is_none());
        drop(reader);

        assert_eq!(first.count, 1);
        assert_eq!(first.name_data, b"a");
        assert_eq!(first.name_offsets, [0, 1]);
        assert_eq!(first.description_data, "é".as_bytes());
        assert_eq!(first.description_offsets, [0, 2]);
        assert_eq!(first.sequence_data, b"x");
        assert_eq!(first.sequence_offsets, [0, 1]);
        assert_eq!(first.quality_data, b"!");
        assert_eq!(first.quality_offsets, [0, 1]);
        assert_eq!(second.count, 1);
        assert_eq!(second.name_data, b"oversized");
        assert_eq!(second.sequence_data, b"12345678");
        assert_eq!(third.count, 1);
        assert_eq!(third.name_data, b"z");
        assert_eq!(third.sequence_offsets, [0, 0]);
    }
}
