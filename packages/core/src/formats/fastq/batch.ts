import { Match, Predicate } from "effect";
import { createFastaRecord } from "@genotype-ts/core/constructors";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { GenotypeString, genotypeStringInternal } from "../../internal/genotype-string";
import {
  checkFastqBatch,
  checkFastqLayout,
  materializeFastqBatch,
} from "../../internal/fastq-batch";
import type { FastaSequence, FastqSequence, QualityEncoding } from "@genotype-ts/core/types";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

type FastqFields = readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array];

const emptyField = new Uint8Array(0);
const offsetsPerRecord = 4 * Uint32Array.BYTES_PER_ELEMENT;

const qualityBytes = Match.type<FastaSequence | FastqSequence>().pipe(
  Match.discriminatorsExhaustive("format")({
    fasta: () => emptyField,
    fastq: (record) => genotypeStringInternal.mutableBytes(record.quality),
  })
);

function encodeFields(record: FastaSequence | FastqSequence): FastqFields {
  const description = Predicate.isUndefined(record.description)
    ? emptyField
    : utf8Encoder.encode(record.description);
  return [
    utf8Encoder.encode(record.id),
    description,
    // Borrow read-only here; packFields copies into independently owned columns.
    genotypeStringInternal.mutableBytes(record.sequence),
    qualityBytes(record),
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

/** Checks transport layout and returns owned operation output; this is not input admission. */
export function unpackFastqBatch(
  batch: FastqBatch,
  qualityEncoding: QualityEncoding
): Iterable<FastqSequence> {
  const checked = checkFastqBatch(batch);
  return materializeFastqBatch(checked, qualityEncoding);
}

/** @internal Decode the same packed columns, with no quality on a FASTA output. */
export function unpackFastaSortBatch(batch: FastqBatch): Iterable<FastaSequence> {
  const checked = checkFastqLayout(batch);
  const { name, description: descriptionColumn, sequence } = checked;
  return Array.from({ length: checked.count }, (_, index) => {
    const nameBytes = Uint8Array.prototype.subarray.call(
      name.data,
      name.offsets[index],
      name.offsets[index + 1]
    );
    const descriptionBytes = Uint8Array.prototype.subarray.call(
      descriptionColumn.data,
      descriptionColumn.offsets[index],
      descriptionColumn.offsets[index + 1]
    );
    const sequenceBytes = Uint8Array.prototype.subarray.call(
      sequence.data,
      sequence.offsets[index],
      sequence.offsets[index + 1]
    );
    const id = utf8Decoder.decode(nameBytes);
    const description = utf8Decoder.decode(descriptionBytes) || undefined;
    const ownedSequence = GenotypeString.fromBytes(sequenceBytes);
    return createFastaRecord({ id, description, sequence: ownedSequence });
  });
}
