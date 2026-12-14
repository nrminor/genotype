import {
  Array,
  Cause,
  Effect,
  Match,
  Option,
  Predicate,
  Pull,
  Result,
  Schema,
  SchemaIssue,
  Stream,
} from "effect";
import { BatchLimits } from "@genotype-ts/core/backend/common";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import type { FastaSequence, FastqSequence } from "@genotype-ts/core/types";
import { fastqPackingIssue } from "./fastq-record";
import { genotypeStringInternal } from "./genotype-string";

export const defaultBatchLimits = BatchLimits.make({
  maxRecords: 4096,
  targetBytes: 8 * 1024 * 1024,
});

const encoder = new TextEncoder();
const emptyField = new Uint8Array(0);
const offsetBytes = 4 * Uint32Array.BYTES_PER_ELEMENT;
const maxColumnBytes = 0xffff_ffff;
const maxRecords = maxColumnBytes - 1;

type FastqFields = readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array];

const qualityBytes = Match.type<FastaSequence | FastqSequence>().pipe(
  Match.discriminatorsExhaustive("format")({
    fasta: () => emptyField,
    fastq: (record) => genotypeStringInternal.mutableBytes(record.quality),
  })
);

// Borrow only until append copies the fields, before pulling the next record.
function encodeFields(record: FastaSequence | FastqSequence): FastqFields {
  const description = Predicate.isUndefined(record.description)
    ? emptyField
    : encoder.encode(record.description);

  const sequence = genotypeStringInternal.mutableBytes(record.sequence);
  return [encoder.encode(record.id), description, sequence, qualityBytes(record)];
}

class PackedColumn {
  private storage = new Uint8Array(0);
  private length = 0;
  readonly offsets = [0];

  fits(field: Uint8Array) {
    return field.length <= maxColumnBytes - this.length;
  }

  append(field: Uint8Array) {
    const end = this.length + field.length;
    if (end > this.storage.length) {
      const capacity = Math.min(maxColumnBytes, Math.max(end, this.storage.length * 2));
      const next = new Uint8Array(capacity);
      next.set(this.storage);
      this.storage = next;
    }
    this.storage.set(field, this.length);
    this.length = end;
    this.offsets.push(end);
  }

  get data() {
    return this.storage.subarray(0, this.length);
  }
}

class BatchColumns {
  private readonly name = new PackedColumn();
  private readonly description = new PackedColumn();
  private readonly sequence = new PackedColumn();
  private readonly quality = new PackedColumn();

  get count() {
    return this.name.offsets.length - 1;
  }

  fits([name, description, sequence, quality]: FastqFields) {
    return (
      this.name.fits(name) &&
      this.description.fits(description) &&
      this.sequence.fits(sequence) &&
      this.quality.fits(quality)
    );
  }

  append([name, description, sequence, quality]: FastqFields) {
    this.name.append(name);
    this.description.append(description);
    this.sequence.append(sequence);
    this.quality.append(quality);
  }

  finish(): FastqBatch {
    return {
      count: this.count,
      nameData: this.name.data,
      nameOffsets: Uint32Array.from(this.name.offsets),
      descriptionData: this.description.data,
      descriptionOffsets: Uint32Array.from(this.description.offsets),
      sequenceData: this.sequence.data,
      sequenceOffsets: Uint32Array.from(this.sequence.offsets),
      qualityData: this.quality.data,
      qualityOffsets: Uint32Array.from(this.quality.offsets),
    };
  }
}

const isRangeError = Schema.is(Schema.instanceOf(RangeError));

function packingError(message: string): Schema.SchemaError {
  return new Schema.SchemaError(new SchemaIssue.InvalidValue({ message }));
}

function packingRangeError(cause: unknown): Schema.SchemaError {
  if (isRangeError(cause)) return packingError(cause.message);
  throw cause;
}

const noBatches = Result.succeed<readonly FastqBatch[]>([]);

export class FastqPacking {
  private columns = new BatchColumns();
  private bytes = offsetBytes;

  constructor(private readonly limits: BatchLimits) {}

  push(
    record: FastaSequence | FastqSequence
  ): Result.Result<readonly FastqBatch[], Schema.SchemaError> {
    try {
      return this.add(encodeFields(record));
    } catch (cause) {
      return Result.fail(packingRangeError(cause));
    }
  }

  finish(): Result.Result<readonly FastqBatch[], Schema.SchemaError> {
    if (this.columns.count === 0) return noBatches;
    return Result.try({
      try: () => [this.flush()],
      catch: packingRangeError,
    });
  }

  private add(fields: FastqFields) {
    const rowBytes = fields.reduce((sum, field) => sum + field.length, offsetBytes);
    if (rowBytes > maxColumnBytes && fields.some((field) => field.length > maxColumnBytes)) {
      return Result.fail(packingError("FASTQ batch field exceeds u32 offsets"));
    }
    const nextBytes = this.bytes + rowBytes;
    const columnFull = nextBytes > maxColumnBytes && !this.columns.fits(fields);
    let before: FastqBatch | undefined;
    if (this.columns.count > 0 && (nextBytes > this.limits.targetBytes || columnFull)) {
      before = this.flush();
    }
    if (this.columns.count >= maxRecords) {
      return Result.fail(packingError("FASTQ batch record count exceeds u32 offsets"));
    }
    this.columns.append(fields);
    this.bytes += rowBytes;

    if (this.columns.count === this.limits.maxRecords || this.bytes >= this.limits.targetBytes) {
      const current = this.flush();
      return Result.succeed(Predicate.isUndefined(before) ? [current] : [before, current]);
    }
    return Predicate.isUndefined(before) ? noBatches : Result.succeed([before]);
  }

  private flush(): FastqBatch {
    const packed = this.columns.finish();
    this.columns = new BatchColumns();
    this.bytes = offsetBytes;
    return packed;
  }
}

function packWriterRecord(packing: FastqPacking, record: FastqSequence) {
  const issue = fastqPackingIssue(record);
  if (Predicate.isNotUndefined(issue)) return Result.fail(new Schema.SchemaError(issue));
  return packing.push(record);
}

export async function* packWriterInput(
  input: AsyncIterator<FastqSequence>,
  signal: AbortSignal,
  limits: BatchLimits,
  onDrained: () => void
): AsyncGenerator<Array.NonEmptyReadonlyArray<FastqBatch>, Schema.SchemaError | undefined> {
  const packing = new FastqPacking(limits);
  while (!signal.aborted) {
    const item = await input.next();
    if (item.done) onDrained();
    if (signal.aborted) break;
    const packed = item.done ? packing.finish() : packWriterRecord(packing, item.value);
    if (Result.isFailure(packed)) return packed.failure;
    if (Array.isReadonlyArrayNonEmpty(packed.success)) yield packed.success;
    if (item.done) break;
  }
  return undefined;
}

/** Stop processing a source chunk as soon as a transition emits output. */
export function packFastqBatchStream<E, R>(
  records: Stream.Stream<FastqSequence, E, R>,
  limits: BatchLimits
): Stream.Stream<FastqBatch, E | Schema.SchemaError, R> {
  return Stream.transformPull(records, (pull) => {
    const packing = new FastqPacking(limits);
    const read = pull.pipe(
      Effect.map(Option.some),
      Pull.catchDone(() => Effect.succeed(Option.none()))
    );
    let current = Array.empty<FastqSequence>()[Symbol.iterator]();
    let done = false;

    const nextBatch = Effect.gen(function* () {
      while (!done) {
        let item = current.next();
        if (item.done) {
          const rows = yield* read;
          if (Option.isNone(rows)) {
            done = true;
          } else {
            current = rows.value[Symbol.iterator]();
            item = current.next();
          }
        }
        const packed = item.done ? packing.finish() : packWriterRecord(packing, item.value);
        if (Result.isFailure(packed)) return yield* Effect.fail(packed.failure);
        if (Array.isReadonlyArrayNonEmpty(packed.success)) return packed.success;
      }
      return yield* Cause.done();
    });
    return Effect.succeed(nextBatch);
  });
}
