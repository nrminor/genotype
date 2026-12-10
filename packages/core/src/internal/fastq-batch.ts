import { Predicate, Schema, SchemaIssue } from "effect";
import type { FastqBatch } from "../backend/types";
import { GenotypeString } from "./genotype-string";
import { firstFastqContentIssue } from "./fastq-record";
import type { FastqSequence, QualityEncoding } from "./fastq-record";

type Column = { data: Uint8Array; offsets: Uint32Array };
const isUint8Array = Schema.is(Schema.instanceOf(Uint8Array));
const isUint32Array = Schema.is(Schema.instanceOf(Uint32Array));
export type CheckedFastqBatch = {
  count: number;
  name: Column;
  description: Column;
  sequence: Column;
  quality: Column;
};

function fail(path: (string | number)[], message: string): never {
  const issue = new SchemaIssue.InvalidValue({ message });
  const pointer = new SchemaIssue.Pointer(path, issue);
  throw new Schema.SchemaError(pointer);
}

function checkColumn(count: number, data: Uint8Array, offsets: Uint32Array, name: string): Column {
  if (!isUint8Array(data)) fail([`${name}Data`], "Expected Uint8Array");
  if (!isUint32Array(offsets)) fail([`${name}Offsets`], "Expected Uint32Array");
  if (offsets.length !== count + 1) fail([`${name}Offsets`], "Incorrect offset count");
  if (offsets[0] !== 0) fail([`${name}Offsets`, 0], "Offsets must start at zero");
  for (let i = 1; i < offsets.length; i++) {
    const current = offsets[i]!;
    if (current < offsets[i - 1]!) fail([`${name}Offsets`, i], "Offsets must be monotonic");
    if (current > data.length) fail([`${name}Offsets`, i], "Offset exceeds column length");
  }
  if (offsets[count] !== data.length)
    fail([`${name}Offsets`, count], "Terminal offset must equal column length");
  return { data, offsets };
}

export function checkFastqLayout(batch: FastqBatch): CheckedFastqBatch {
  if (!Predicate.isObjectOrArray(batch)) fail([], "Expected a FASTQ batch object");
  const {
    count,
    nameData,
    nameOffsets,
    descriptionData,
    descriptionOffsets,
    sequenceData,
    sequenceOffsets,
    qualityData,
    qualityOffsets,
  } = batch;
  if (!Number.isInteger(count) || count < 0 || count > 0xffff_fffe)
    fail(["count"], "Invalid record count");
  const name = checkColumn(count, nameData, nameOffsets, "name");
  const description = checkColumn(count, descriptionData, descriptionOffsets, "description");
  const sequence = checkColumn(count, sequenceData, sequenceOffsets, "sequence");
  const quality = checkColumn(count, qualityData, qualityOffsets, "quality");
  return { count, name, description, sequence, quality };
}

export function checkFastqBatch(batch: FastqBatch, recordStart = 0): CheckedFastqBatch {
  const checked = checkFastqLayout(batch);
  for (let i = 0; i < checked.count; i++) {
    const sequenceLength = checked.sequence.offsets[i + 1]! - checked.sequence.offsets[i]!;
    const qualityLength = checked.quality.offsets[i + 1]! - checked.quality.offsets[i]!;
    if (sequenceLength !== qualityLength) {
      fail(["records", recordStart + i, "quality"], "Sequence and quality lengths differ");
    }
  }
  return checked;
}

function bytes(column: Column, row: number): Uint8Array {
  return new Uint8Array(
    column.data.buffer,
    column.data.byteOffset + column.offsets[row]!,
    column.offsets[row + 1]! - column.offsets[row]!
  );
}

export function firstQualitySample(batch: CheckedFastqBatch): string {
  return new TextDecoder().decode(bytes(batch.quality, 0));
}

function text(
  column: Column,
  row: number,
  field: string,
  decoder: TextDecoder,
  recordStart: number
): string {
  try {
    return decoder.decode(bytes(column, row));
  } catch {
    return fail(["records", recordStart + row, field], "Invalid UTF-8");
  }
}

function materialize(
  batch: CheckedFastqBatch,
  encoding: QualityEncoding,
  decoder: TextDecoder,
  recordStart: number
): FastqSequence[] {
  return Array.from({ length: batch.count }, (_, i): FastqSequence => {
    const id = text(batch.name, i, "id", decoder, recordStart);
    const description = text(batch.description, i, "description", decoder, recordStart);
    const sequence = GenotypeString.fromBytes(bytes(batch.sequence, i));
    const quality = GenotypeString.fromBytes(bytes(batch.quality, i));
    return {
      id,
      sequence,
      quality,
      qualityEncoding: encoding,
      format: "fastq",
      length: sequence.length,
      ...(description ? { description } : {}),
    };
  });
}

/** Materializes an operation reply; it does not apply external input policy. */
export function materializeFastqBatch(
  batch: CheckedFastqBatch,
  encoding: QualityEncoding
): FastqSequence[] {
  return materialize(batch, encoding, new TextDecoder("utf-8", { ignoreBOM: true }), 0);
}

/** Materializes and admits a whole reader batch before any record escapes. */
export function admitFastqBatch(
  batch: CheckedFastqBatch,
  encoding: QualityEncoding,
  recordStart = 0
): FastqSequence[] {
  const records = materialize(
    batch,
    encoding,
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
    recordStart
  );
  for (const [index, record] of records.entries()) {
    const issue = firstFastqContentIssue(record);
    if (issue) {
      const pointer = new SchemaIssue.Pointer(["records", recordStart + index], issue);
      throw new Schema.SchemaError(pointer);
    }
  }
  return records;
}
