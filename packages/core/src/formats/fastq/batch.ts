import { createFastaRecord, createFastqRecord } from "@genotype-ts/core/constructors";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { GenotypeString, genotypeStringInternal } from "@genotype-ts/core/genotype-string";
import type { FastaSequence, FastqSequence, QualityEncoding } from "@genotype-ts/core/types";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

type FastqFields = readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array];

const emptyField = new Uint8Array(0);
const offsetsPerRecord = 4 * Uint32Array.BYTES_PER_ELEMENT;

function encodeFields(record: FastaSequence | FastqSequence): FastqFields {
  return [
    utf8Encoder.encode(record.id),
    record.description === undefined ? emptyField : utf8Encoder.encode(record.description),
    // Borrow read-only here; packFields copies into independently owned columns.
    genotypeStringInternal.mutableBytes(record.sequence),
    record.format === "fastq" ? genotypeStringInternal.mutableBytes(record.quality) : emptyField,
  ];
}

export function packFastqBatch(sequences: readonly FastqSequence[]): FastqBatch {
  return packFields(sequences.map(encodeFields));
}

/** @internal Packs whole records, counting UTF-8 bytes and every offset. */
export async function* packFastqBatches(
  sequences: AsyncIterable<FastaSequence | FastqSequence>,
  targetBytes: number,
  targetRecords: number
): AsyncGenerator<FastqBatch> {
  let rows: FastqFields[] = [];
  let bytes = offsetsPerRecord;
  for await (const record of sequences) {
    const fields = encodeFields(record);
    const rowBytes = fields.reduce((sum, field) => sum + field.length, offsetsPerRecord);
    if (rows.length > 0 && bytes + rowBytes > targetBytes) {
      yield packFields(rows);
      rows = [];
      bytes = offsetsPerRecord;
    }
    rows.push(fields);
    bytes += rowBytes;
    if (rows.length === targetRecords || bytes >= targetBytes) {
      yield packFields(rows);
      rows = [];
      bytes = offsetsPerRecord;
    }
  }
  if (rows.length > 0) yield packFields(rows);
}

function packFields(rows: readonly FastqFields[]): FastqBatch {
  if (rows.length >= 0xffffffff) {
    throw new RangeError("FASTQ batch record count exceeds u32 offsets");
  }

  const name = packColumn(rows, 0);
  const description = packColumn(rows, 1);
  const sequence = packColumn(rows, 2);
  const quality = packColumn(rows, 3);
  return {
    count: rows.length,
    nameData: name.data,
    nameOffsets: name.offsets,
    descriptionData: description.data,
    descriptionOffsets: description.offsets,
    sequenceData: sequence.data,
    sequenceOffsets: sequence.offsets,
    qualityData: quality.data,
    qualityOffsets: quality.offsets,
  };
}

function packColumn(rows: readonly FastqFields[], column: 0 | 1 | 2 | 3) {
  const offsets = new Uint32Array(rows.length + 1);
  let length = 0;
  for (const [index, row] of rows.entries()) {
    length += row[column].length;
    if (length > 0xffffffff) throw new RangeError("FASTQ batch field exceeds u32 offsets");
    offsets[index + 1] = length;
  }

  const data = new Uint8Array(length);
  let offset = 0;
  for (const row of rows) {
    const bytes = row[column];
    data.set(bytes, offset);
    offset += bytes.length;
  }
  return { data, offsets };
}

export function* unpackFastqBatch(
  batch: FastqBatch,
  qualityEncoding: QualityEncoding
): Iterable<FastqSequence> {
  for (let index = 0; index < batch.count; index++) {
    const nameStart = batch.nameOffsets[index]!;
    const nameEnd = batch.nameOffsets[index + 1]!;
    const descriptionStart = batch.descriptionOffsets[index]!;
    const descriptionEnd = batch.descriptionOffsets[index + 1]!;
    const sequenceStart = batch.sequenceOffsets[index]!;
    const sequenceEnd = batch.sequenceOffsets[index + 1]!;
    const qualityStart = batch.qualityOffsets[index]!;
    const qualityEnd = batch.qualityOffsets[index + 1]!;

    const description =
      descriptionEnd > descriptionStart
        ? utf8Decoder.decode(batch.descriptionData.subarray(descriptionStart, descriptionEnd))
        : undefined;

    yield createFastqRecord({
      id: utf8Decoder.decode(batch.nameData.subarray(nameStart, nameEnd)),
      sequence: GenotypeString.fromBytes(batch.sequenceData.subarray(sequenceStart, sequenceEnd)),
      quality: GenotypeString.fromBytes(batch.qualityData.subarray(qualityStart, qualityEnd)),
      qualityEncoding,
      description,
    });
  }
}

/** @internal Decode the same packed columns, with no quality on a FASTA output. */
export function* unpackFastaSortBatch(batch: FastqBatch): Iterable<FastaSequence> {
  for (let i = 0; i < batch.count; i++) {
    const description = utf8Decoder.decode(
      batch.descriptionData.subarray(batch.descriptionOffsets[i], batch.descriptionOffsets[i + 1])
    );
    yield createFastaRecord({
      id: utf8Decoder.decode(
        batch.nameData.subarray(batch.nameOffsets[i], batch.nameOffsets[i + 1])
      ),
      description: description || undefined,
      sequence: GenotypeString.fromBytes(
        batch.sequenceData.subarray(batch.sequenceOffsets[i], batch.sequenceOffsets[i + 1])
      ),
    });
  }
}
