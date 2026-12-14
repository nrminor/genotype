import { Result, Schema, SchemaIssue } from "effect";
import type { FastqBatch } from "../backend/types";
import { BindingBytes } from "./backend-errors";
import { GenotypeString } from "./genotype-string";
import { firstFastqContentIssue } from "./fastq-record";
import type { FastqSequence, QualityEncoding } from "./fastq-record";

type Column = { data: Uint8Array; offsets: Uint32Array };
export type CheckedFastqBatch = {
  count: number;
  name: Column;
  description: Column;
  sequence: Column;
  quality: Column;
};

const Offsets = Schema.instanceOf(Uint32Array);

export const FastqData = Schema.Struct({
  count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_fffe })),
  nameData: BindingBytes,
  descriptionData: BindingBytes,
  sequenceData: BindingBytes,
  qualityData: BindingBytes,
});

export function fastqColumns(batch: FastqBatch): CheckedFastqBatch {
  return {
    count: batch.count,
    name: { data: batch.nameData, offsets: batch.nameOffsets },
    description: { data: batch.descriptionData, offsets: batch.descriptionOffsets },
    sequence: { data: batch.sequenceData, offsets: batch.sequenceOffsets },
    quality: { data: batch.qualityData, offsets: batch.qualityOffsets },
  };
}

function invalid(path: (string | number)[], message: string) {
  return new SchemaIssue.Pointer(path, new SchemaIssue.InvalidValue({ message }));
}

function descending(value: number, index: number, offsets: Uint32Array) {
  return index > 0 && value < offsets[index - 1]!;
}

export function offsetIssue(offsets: Uint32Array, length: number, count: number, field: string) {
  if (offsets.length !== count + 1) return invalid([field], "Incorrect offset count");
  if (offsets[0] !== 0) return invalid([field, 0], "Offsets must start at zero");
  if (offsets[count] !== length)
    return invalid([field, count], "Terminal offset must equal column length");
  // With the last offset fixed, monotonicity also proves every intermediate bound.
  const index = offsets.findIndex(descending);
  if (index >= 0) return invalid([field, index], "Offsets must be monotonic");
  return undefined;
}

function layoutIssue(batch: FastqBatch) {
  const { count } = batch;
  return (
    offsetIssue(batch.nameOffsets, batch.nameData.length, count, "nameOffsets") ??
    offsetIssue(
      batch.descriptionOffsets,
      batch.descriptionData.length,
      count,
      "descriptionOffsets"
    ) ??
    offsetIssue(batch.sequenceOffsets, batch.sequenceData.length, count, "sequenceOffsets") ??
    offsetIssue(batch.qualityOffsets, batch.qualityData.length, count, "qualityOffsets")
  );
}

export const FastqLayout = Schema.Struct({
  ...FastqData.fields,
  nameOffsets: Offsets,
  descriptionOffsets: Offsets,
  sequenceOffsets: Offsets,
  qualityOffsets: Offsets,
}).check(Schema.makeFilter(layoutIssue));

// Both columns start at zero, so equal cumulative offsets imply equal row lengths.
export const PackedFastq = FastqLayout.check(
  Schema.makeFilter((batch) => {
    const end = batch.sequenceOffsets.findIndex((offset, i) => offset !== batch.qualityOffsets[i]);
    if (end > 0)
      return invalid(["records", end - 1, "quality"], "Sequence and quality lengths differ");
    return undefined;
  })
);

// The sorter also transports FASTA rows, which have no quality column contents.
const decodeLayout = Schema.decodeUnknownSync(FastqLayout);
const decodeFastq = Schema.decodeUnknownSync(PackedFastq);
export function checkFastqLayout(batch: unknown): CheckedFastqBatch {
  return fastqColumns(decodeLayout(batch));
}

export function checkFastqBatch(batch: unknown): CheckedFastqBatch {
  return fastqColumns(decodeFastq(batch));
}

function bytes(column: Column, row: number): Uint8Array {
  const { data, offsets } = column;
  return new Uint8Array(
    data.buffer,
    data.byteOffset + offsets[row]!,
    offsets[row + 1]! - offsets[row]!
  );
}

export function firstQualitySample(batch: CheckedFastqBatch): string {
  return new TextDecoder().decode(bytes(batch.quality, 0));
}

const isDecodingError = Schema.is(Schema.instanceOf(TypeError));

function text(decoder: TextDecoder, input: Uint8Array, row: number, field: "id" | "description") {
  try {
    return decoder.decode(input);
  } catch (cause) {
    if (!isDecodingError(cause)) throw cause;
    throw new Schema.SchemaError(invalid(["records", row, field], "Invalid UTF-8"));
  }
}

function materialize(
  batch: CheckedFastqBatch,
  encoding: QualityEncoding,
  decoder: TextDecoder,
  recordStart: number
) {
  return Array.from({ length: batch.count }, (_, i): FastqSequence => {
    const row = recordStart + i;
    const id = text(decoder, bytes(batch.name, i), row, "id");
    const description = text(decoder, bytes(batch.description, i), row, "description");
    const sequence = GenotypeString.fromBytes(bytes(batch.sequence, i));
    const quality = GenotypeString.fromBytes(bytes(batch.quality, i));
    return {
      id,
      sequence,
      quality,
      qualityEncoding: encoding,
      format: "fastq",
      length: sequence.length,
      ...(description && { description }),
    };
  });
}

/** Materializes an operation reply; it does not apply external input policy. */
export function materializeFastqBatch(
  batch: CheckedFastqBatch,
  encoding: QualityEncoding
): FastqSequence[] {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return materialize(batch, encoding, decoder, 0);
}

/** Materialize and admit a whole reader batch before any record escapes. */
export function admitFastqRecords(
  batch: CheckedFastqBatch,
  encoding: QualityEncoding,
  recordStart: number
): Result.Result<FastqSequence[], Schema.SchemaError> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const decoded = Result.try({
    try: () => materialize(batch, encoding, decoder, recordStart),
    catch: (cause) => {
      if (Schema.isSchemaError(cause)) return cause;
      throw cause;
    },
  });
  if (Result.isFailure(decoded)) return decoded;
  for (const [index, record] of decoded.success.entries()) {
    const issue = firstFastqContentIssue(record);
    if (issue) {
      const pointer = new SchemaIssue.Pointer(["records", recordStart + index], issue);
      return Result.fail(new Schema.SchemaError(pointer));
    }
  }
  return decoded;
}
