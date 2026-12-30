import type {
  AbstractSequence,
  FastqSequence,
  FastaSequence,
  KmerSequence,
  FASTXSequence,
  QualityScoreBearing,
} from "../types";
import {
  checkedScores,
  fastqFromColumns,
  GenotypeStringSchema,
  QualityEncodingSchema,
} from "./fastq-record";
import { GenotypeString } from "@genotype-ts/core/genotype-string";
import { genotypeStringInternal } from "./genotype-string";
import { BackendService, type BackendError } from "@genotype-ts/core/backend/common";
import { TransformOp, type TransformResult } from "../backend/kernel-types";
import {
  Array,
  Cause,
  type Context,
  Effect,
  flow,
  identity,
  Iterable,
  Match,
  Option,
  Predicate,
  Result,
  Schema,
  Stream,
  type Types,
} from "effect";
import {
  decodeDetached,
  alignmentWithBases,
  trimSoftClips,
  requireScores,
  type Scored,
  type Unscored,
  type AlignmentRecord,
  type UnmappedRead,
} from "./alignment-record";
import {
  alignmentPattern,
  fastqPattern,
  FastaFormat,
  invalidSequence,
  optionalMetadata,
} from "./sequence-fields";
import { constVoid } from "effect/Function";
import { ChunkCursor } from "./chunk-cursor";
import { span, project } from "./cigar";

const limits = { records: 4096, bytes: 8 * 1024 * 1024 };
const offsetBytes = 2 * Uint32Array.BYTES_PER_ELEMENT;
const maxColumnBytes = 0xffff_ffff;

// A chunk can span several batches. Leave a record that doesn't fit at the
// cursor, but always admit a representable oversized record on its own.
const nextBatch = Effect.fnUntraced(function* <A extends FASTXSequence, E>(
  cursor: ChunkCursor<A, E>
) {
  const batch: A[] = [];
  let bytes = offsetBytes;
  if (cursor.done) return yield* Cause.done();

  while (batch.length < limits.records && bytes + offsetBytes <= limits.bytes) {
    if (cursor.empty) yield* cursor.refill;
    if (cursor.done) break;
    const read = cursor.peek();
    const bases = read.sequence.length;
    const scores = read.quality?.length ?? 0;
    if (bases > maxColumnBytes || scores > maxColumnBytes) {
      return yield* Effect.fromResult(invalidSequence("Column too large"));
    }
    const size = bases + scores + offsetBytes;
    if (batch.length > 0 && bytes + size > limits.bytes) break;

    batch.push(cursor.take());
    bytes += size;
  }

  if (!Array.isReadonlyArrayNonEmpty(batch)) return yield* Cause.done();
  return [batch] as const;
});

function batches<A extends FASTXSequence, E, R>(source: Stream.Stream<A, E, R>) {
  return Stream.transformPull(source, (pull) => {
    const records = new ChunkCursor(pull);
    return Effect.succeed(nextBatch(records));
  });
}

// Compute exact offsets, then copy straight into one owned browser-safe column.
function packColumn<A>(
  reads: ReadonlyArray<A>,
  column: (record: A) => GenotypeString
): TransformResult {
  const offsets = new Uint32Array(reads.length + 1);
  let bytes = 0;
  for (let i = 0; i < reads.length; i++) {
    bytes += column(reads[i]!).length;
    offsets[i + 1] = bytes;
  }
  const data = new Uint8Array(bytes);
  for (let i = 0; i < reads.length; i++) {
    data.set(genotypeStringInternal.mutableBytes(column(reads[i]!)), offsets[i]);
  }
  return { data, offsets };
}

const unpack = ({ data, offsets }: TransformResult, i: number) =>
  GenotypeString.fromBytes(data.subarray(offsets[i], offsets[i + 1]));

const OffByDefault = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)));

export const BuiltIns = Schema.Struct({
  reverse: OffByDefault,
  complement: OffByDefault,
  reverseComplement: OffByDefault,
  upperCase: OffByDefault,
  lowerCase: OffByDefault,
  toRNA: OffByDefault,
  toDNA: OffByDefault,
  trimSoftClips: OffByDefault,
});

export type BuiltIns = typeof BuiltIns.Type;
export type Options = typeof BuiltIns.Encoded;

export const decodeTransform = Schema.decodeResult(BuiltIns, { onExcessProperty: "error" });

const orientation = Match.type<BuiltIns>().pipe(
  Match.when({ reverseComplement: true }, () => [TransformOp.ReverseComplement]),
  Match.when({ complement: true, reverse: true }, () => [
    TransformOp.Complement,
    TransformOp.Reverse,
  ]),
  Match.when({ complement: true }, () => [TransformOp.Complement]),
  Match.when({ reverse: true }, () => [TransformOp.Reverse]),
  Match.orElse(() => [])
);

const alphabet = Match.type<BuiltIns>().pipe(
  Match.when({ toRNA: true }, () => [TransformOp.ToRna]),
  Match.when({ toDNA: true }, () => [TransformOp.ToDna]),
  Match.orElse(() => [])
);

const casing = Match.type<BuiltIns>().pipe(
  Match.when({ upperCase: true }, () => [TransformOp.UpperCase]),
  Match.when({ lowerCase: true }, () => [TransformOp.LowerCase]),
  Match.orElse(() => [])
);

function operations(options: BuiltIns) {
  return Array.flatten([orientation(options), alphabet(options), casing(options)]);
}

export type TransformError = BackendError | Schema.SchemaError;

type SequenceShape<A> = A extends FastaSequence
  ? FastaSequence
  : A extends KmerSequence<infer K>
    ? KmerSequence<K>
    : AbstractSequence;
type Scores<A> = A extends QualityScoreBearing ? QualityScoreBearing : unknown;

/** Keep the format and proven provenance, not refinements of the old content. */
export type Changed<A extends AbstractSequence> = A extends Scored
  ? Scored
  : A extends Unscored
    ? Unscored
    : A extends UnmappedRead
      ? UnmappedRead
      : A extends FastqSequence
        ? FastqSequence
        : SequenceShape<A> & Scores<A>;

type General = Options & { readonly trimSoftClips?: false };
export type TransformOptions<A = AbstractSequence> = [A] extends [AlignmentRecord]
  ? Options
  : General;
type Accepts<O> = [O] extends [General] ? AbstractSequence : AlignmentRecord;

const Window = Schema.Struct({
  id: Schema.String,
  description: optionalMetadata(Schema.String),
  lineNumber: optionalMetadata(Schema.Number),
  sequence: GenotypeStringSchema,
  length: Schema.Int,
  quality: Schema.optionalKey(GenotypeStringSchema),
  qualityEncoding: Schema.optionalKey(QualityEncodingSchema),
  kmerSize: Schema.Int.check(Schema.isGreaterThan(0)),
  stepSize: Schema.Int.check(Schema.isGreaterThan(0)),
  originalId: Schema.String,
  startPosition: Schema.Int,
  endPosition: Schema.Int,
  coordinateSystem: Schema.Literals(["0-based", "1-based"]),
  suffix: Schema.String,
  isWrapped: Schema.Boolean,
  windowIndex: Schema.Int,
}).check(
  Schema.makeFilter(
    (read) => (read.length > 0 && read.length <= read.kmerSize) || "Invalid window width"
  )
);
const decodeWindow = Schema.decodeUnknownResult(Window);

type Input =
  | FASTXSequence
  | FastaSequence
  | FastqSequence
  | UnmappedRead
  | KmerSequence
  | AlignmentRecord;
type Measured = Option.Option<QualityScoreBearing>;

function sequenceRecord(read: AbstractSequence, scores: Measured, fasta: boolean) {
  const output: Types.Mutable<FASTXSequence | FastaSequence> = fasta
    ? { format: FastaFormat.literal, id: read.id, sequence: read.sequence, length: read.length }
    : { id: read.id, sequence: read.sequence, length: read.length };
  if (Predicate.isNotUndefined(read.description)) output.description = read.description;
  if (Predicate.isNotUndefined(read.lineNumber)) output.lineNumber = read.lineNumber;
  if (Option.isSome(scores)) {
    output.quality = scores.value.quality;
    output.qualityEncoding = scores.value.qualityEncoding;
  }
  return Result.succeed(output);
}

// Keep this precedence in sync with Changed. A detached read can also carry a
// format refinement. Its checked history takes precedence over FASTQ or FASTA.
const projectRead = Match.fn((read: Input, _scores: Measured) => read).pipe(
  Match.when({ sourceAlignment: Match.any }, (read) => decodeDetached(read)),
  Match.when(fastqPattern, (read, _, scores) => {
    if (Option.isNone(scores)) return invalidSequence("FASTQ requires scores");
    const { quality, qualityEncoding } = scores.value;
    return Result.succeed(fastqFromColumns(read, read.sequence, quality, qualityEncoding));
  }),
  Match.when({ format: FastaFormat.literal }, (read, _, scores) =>
    sequenceRecord(read, scores, true)
  ),
  Match.when({ kmerSize: Match.any }, (read) => decodeWindow(read)),
  Match.orElse((read, _, scores) => sequenceRecord(read, scores, false))
);

function prepareRead(read: FASTXSequence, options: BuiltIns) {
  if (options.trimSoftClips) return invalidSequence("Only an alignment can be soft-clipped");
  const admitted = checkedScores(read);
  if (Result.isFailure(admitted)) return Result.fail(admitted.failure);

  const { id, sequence, length } = read;
  if (
    sequence.length !== length ||
    genotypeStringInternal.mutableBytes(sequence).length !== length
  ) {
    return invalidSequence(`${id}: stale length or non-ASCII bases`);
  }
  const scores = admitted.success;
  if (
    Option.isSome(scores) &&
    genotypeStringInternal.mutableBytes(scores.value.quality).length !== length
  ) {
    return invalidSequence(`${id}: mismatched scores`);
  }
  return projectRead(read, scores);
}

function prepareAlignment(read: AlignmentRecord, options: BuiltIns) {
  const reverse = options.reverse || options.reverseComplement;
  // Only the reverse complement of an already unmapped read has a valid
  // attached orientation. A bare reversal cannot be represented by the flag.
  if (
    reverse &&
    ((read.flag & 4) === 0 ||
      read.cigar !== "*" ||
      !(options.reverseComplement || options.complement))
  ) {
    return invalidSequence(`${read.id}: call Alignment.unmap before reordering this alignment`);
  }

  const substitute =
    options.complement || options.reverseComplement || options.toRNA || options.toDNA;
  if (substitute && read.sequence.includes("=")) {
    return invalidSequence(`${read.id}: resolve reference-dependent bases before substitution`);
  }
  if (reverse || options.trimSoftClips) {
    const scored = requireScores(read);
    return options.trimSoftClips ? Result.flatMap(scored, trimSoftClips) : scored;
  }
  if (substitute && (read.flag & 4) === 0) {
    return Result.map(span(read.cigar, read.length), () => read);
  }
  return Result.succeed(read);
}

const prepare = Match.fn((read: Input, _options: BuiltIns) => read).pipe(
  Match.when(alignmentPattern, (read, _, options) =>
    Result.flatMap(alignmentWithBases(read), (alignment) => prepareAlignment(alignment, options))
  ),
  Match.orElse((read, _, options) => prepareRead(read, options))
);

function projectAlignment(
  output: Types.Mutable<AlignmentRecord>,
  sequence: GenotypeString,
  options: BuiltIns
) {
  if (options.reverse || options.reverseComplement) {
    output.flag ^= 0x10;
    return;
  }
  if ((output.flag & 4) !== 0 || !(options.complement || options.toRNA || options.toDNA)) return;
  const { cigar, changed } = project(output.cigar, output.sequence, sequence);
  output.cigar = cigar;
  if (changed) output.mappingQuality = 255;
}

// Admission constructs fresh output records. Complete only those private
// copies after both backend columns succeed, never the caller's originals.
const projectIfAligned = Match.fn(
  (output: FASTXSequence | AlignmentRecord, _bases: GenotypeString, _settings: BuiltIns) => output
).pipe(
  Match.when(alignmentPattern, (read, _, bases, settings) =>
    projectAlignment(read, bases, settings)
  ),
  Match.orElse(constVoid)
);

function packScores(reads: ReadonlyArray<FASTXSequence>, settings: BuiltIns) {
  if (!settings.reverse && !settings.reverseComplement) return;
  const measured: GenotypeString[] = [];
  for (const read of reads) {
    if (Predicate.isNotUndefined(read.quality)) measured.push(read.quality);
  }
  if (measured.length) return packColumn(measured, identity);
  return undefined;
}

function prepareBatch(records: Array.NonEmptyReadonlyArray<FASTXSequence>, settings: BuiltIns) {
  const admitted = Iterable.map(records, (record) => prepare(record, settings));
  return Result.map(Result.all(admitted), (reads) => ({
    reads,
    scores: packScores(reads, settings),
  }));
}

export type ComputeBackend = Context.Service.Shape<typeof BackendService>;
type Finish<A, B> = (before: A, after: FASTXSequence) => B;
function finishBatch<A extends AbstractSequence, B>(
  originals: Array.NonEmptyReadonlyArray<A>,
  reads: ReadonlyArray<Types.Mutable<FASTXSequence | AlignmentRecord>>,
  result: TransformResult,
  reversed: TransformResult | undefined,
  selected: BuiltIns,
  finish: Finish<A, B>
) {
  // Only measured records occupied a segment in the quality column.
  let scoreIndex = 0;
  return Array.map(reads, (read, i) => {
    const sequence = unpack(result, i);
    projectIfAligned(read, sequence, selected);
    read.sequence = sequence;
    if (reversed && Predicate.isNotUndefined(read.quality)) {
      read.quality = unpack(reversed, scoreIndex++);
    }
    return finish(originals[i]!, read);
  });
}

const runBatch = Effect.fnUntraced(function* <A extends AbstractSequence, B>(
  originals: Array.NonEmptyReadonlyArray<A>,
  backend: ComputeBackend,
  selected: BuiltIns,
  ops: Array.NonEmptyReadonlyArray<TransformOp>,
  finish: Finish<A, B>
) {
  const { reads, scores } = yield* Effect.fromResult(prepareBatch(originals, selected));
  const bases = packColumn(reads, (read) => read.sequence);
  let result: TransformResult = bases;
  for (const op of ops) result = yield* backend.transformBatch(result.data, bases.offsets, op);
  const reversed = scores
    ? yield* backend.transformBatch(scores.data, scores.offsets, TransformOp.Reverse)
    : undefined;
  return finishBatch(originals, reads, result, reversed, selected, finish);
});

export function apply<A extends AbstractSequence, E, R, B, E2, R2>(
  source: Stream.Stream<A, E, R>,
  selected: BuiltIns,
  acquire: Effect.Effect<ComputeBackend, E2, R2>,
  finish: (before: A, after: Changed<A>) => B
): Stream.Stream<B, E | E2 | TransformError, R | R2>;
export function apply<A extends AbstractSequence, E, R, B, E2, R2>(
  source: Stream.Stream<A, E, R>,
  selected: BuiltIns,
  acquire: Effect.Effect<ComputeBackend, E2, R2>,
  finish: Finish<A, B>
): Stream.Stream<B, E | E2 | TransformError, R | R2> {
  return Array.match(operations(selected), {
    onEmpty: () => {
      if (!selected.trimSoftClips) return source.pipe(Stream.map((read) => finish(read, read)));

      // Validate a complete input chunk before exposing any clipped records.
      const clip = (read: A) =>
        Result.map(prepare(read, selected), (changed) => finish(read, changed));
      return source.pipe(
        Stream.chunks,
        Stream.mapEffect(flow(Iterable.map(clip), Result.all, Effect.fromResult)),
        Stream.flattenIterable
      );
    },
    onNonEmpty: (ops) =>
      Stream.unwrap(
        Effect.map(acquire, (backend) =>
          source.pipe(
            batches,
            Stream.mapEffect((records) => runBatch(records, backend, selected, ops, finish)),
            Stream.flattenIterable
          )
        )
      ),
  });
}

/**
 * Check the settings on each traversal, before pulling input. Trim in stored
 * coordinates, then transform orientation, alphabet and case in that order.
 * Enumerate the result if subsequent operations need its position.
 */
export function transform<const O extends Types.NoExcessProperties<Options, O>>(options: O) {
  return <A extends Accepts<O>, E, R>(
    source: Stream.Stream<A, E, R>
  ): Stream.Stream<Changed<A>, E | TransformError, R | BackendService> =>
    Stream.suspend(() =>
      Result.match(decodeTransform(options), {
        onFailure: Stream.fail,
        onSuccess: (selected) => apply(source, selected, BackendService, (_, changed) => changed),
      })
    );
}
