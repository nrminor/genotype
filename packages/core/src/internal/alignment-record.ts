import { genotypeStringInternal } from "./genotype-string";
import { span } from "./cigar";
import { Match, Result, Schema } from "effect";
import { AlignmentFormat as format, invalidSequence } from "./sequence-fields";
import {
  GenotypeStringSchema,
  OwnedString,
  QualityEncodingSchema,
  QualitySchema,
} from "./fastq-record";

const flag = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }));
const referenceSequence = Schema.String;
const position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0x7fffffff }));
const mappingQuality = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));
const cigar = Schema.String;

const SourceAlignment = Schema.Struct({
  format,
  flag,
  referenceSequence,
  position,
  mappingQuality,
  cigar,
});

const lineNumber = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));
const id = Schema.String;
const description = Schema.optionalKey(Schema.String);
const length = Schema.Int;
const absent = Schema.optionalKey(Schema.Never);
const sequence = GenotypeStringSchema;
const quality = GenotypeStringSchema;
const qualityEncoding = QualityEncodingSchema;

const Scored = Schema.Struct({
  id,
  description,
  lineNumber,
  sequence,
  length,
  format,
  flag,
  referenceSequence,
  position,
  mappingQuality,
  cigar,
  quality,
  qualityEncoding,
});

const Unscored = Schema.Struct({
  id,
  description,
  lineNumber,
  sequence,
  length,
  format,
  flag,
  referenceSequence,
  position,
  mappingQuality,
  cigar,
  quality: absent,
  qualityEncoding: absent,
});

const Raw = Schema.Union([Scored, Unscored]);

const Detached = Schema.Struct({
  id,
  description,
  lineNumber,
  sequence,
  length,
  quality,
  qualityEncoding,
  sourceAlignment: SourceAlignment,
});
/** A raw SAM/BAM record. Unavailable SEQ has zero stored bases; unavailable QUAL omits both fields. */
export type AlignmentRecord = typeof Raw.Type;
/** An owned, scored read with a snapshot, not live mapping coordinates. */
export type UnmappedRead = typeof Detached.Type;
export type Scored = typeof Scored.Type;
export type Unscored = typeof Unscored.Type;

const columns = Schema.makeFilter<AlignmentRecord>((r) => {
  if (
    r.sequence.length !== r.length ||
    genotypeStringInternal.mutableBytes(r.sequence).length !== r.length
  )
    return "Sequence length mismatch or non-ASCII SEQ";
  if (r.sequence.length === 1 && r.sequence.charAt(0) === "*") return "SEQ must be decoded";
  if (r.quality === undefined) return undefined;
  if (!r.quality.length) return `${r.id}: omit missing QUAL and its encoding together`;
  if (
    r.quality.length !== r.length ||
    genotypeStringInternal.mutableBytes(r.quality).length !== r.length
  )
    return `${r.id}: SEQ and QUAL lengths differ`;
  return undefined;
});
const recordSchema = Raw.check(columns);
export const decodeDetached = Schema.decodeUnknownResult(Detached);
export const isAttached = Schema.is(Raw);
const decode = Schema.decodeUnknownResult(recordSchema);

const ScoredInput = Schema.Struct({
  id,
  description,
  lineNumber,
  sequence: OwnedString,
  format,
  flag,
  referenceSequence,
  position,
  mappingQuality,
  cigar,
  quality: OwnedString,
  qualityEncoding: QualityEncodingSchema,
});
const UnscoredInput = Schema.Struct({
  id,
  description,
  lineNumber,
  sequence: OwnedString,
  format,
  flag,
  referenceSequence,
  position,
  mappingQuality,
  cigar,
  quality: absent,
  qualityEncoding: absent,
});
const Input = Schema.Union([ScoredInput, UnscoredInput]);
export type AlignmentRecordInput = typeof Input.Encoded;
export type ScoredInput = typeof ScoredInput.Encoded;
export type UnscoredInput = typeof UnscoredInput.Encoded;

const checkQuality = Schema.decodeResult(QualitySchema);
const fields = Schema.decodeResult(Input, { onExcessProperty: "error" });
/** Construct a checked raw record, owning the supplied columns and deriving length. */
export function createAlignmentRecord(input: ScoredInput): Scored;
export function createAlignmentRecord(input: UnscoredInput): Unscored;
export function createAlignmentRecord(input: AlignmentRecordInput): AlignmentRecord;
export function createAlignmentRecord(input: AlignmentRecordInput) {
  const record = Result.getOrThrow(fields(input));
  if (record.quality !== undefined)
    Result.getOrThrow(
      checkQuality({ quality: record.quality.toString(), encoding: record.qualityEncoding })
    );
  return Result.getOrThrow(decode({ ...record, length: record.sequence.length }));
}

/** Check only the columns the operation needs. Metadata selection may run first. */
export function alignmentWithBases(input: unknown) {
  return Result.flatMap(decode(input), (read) =>
    read.length === 0 ? invalidSequence(`${read.id}: SEQ is unavailable`) : Result.succeed(read)
  );
}

export const requireScores = Match.type<AlignmentRecord>().pipe(
  Match.when({ quality: Match.defined }, (read) => Result.succeed<Scored>(read)),
  Match.orElse((read) => invalidSequence(`${read.id}: QUAL is unavailable`))
);

export function scoredAlignment(input: unknown): Result.Result<Scored, Schema.SchemaError> {
  return Result.flatMap(alignmentWithBases(input), requireScores);
}

/** Clip both stored columns before any orientation change. Hard clips have no stored bases. */
export function trimSoftClips(read: Scored): Result.Result<Scored, Schema.SchemaError> {
  if ((read.flag & 4) !== 0 && read.cigar !== "*") {
    return invalidSequence("Unmapped input has no trusted CIGAR");
  }
  return Result.flatMap(span(read.cigar, read.length), ({ left, right, trimmed }) => {
    if (left + right === 0) return Result.succeed(read);
    const end = read.length - right;
    if (left >= end) return invalidSequence(`${read.id}: no bases remain after trimming`);
    const bases = read.sequence.slice(left, end);
    return Result.succeed({
      ...read,
      cigar: trimmed,
      sequence: bases,
      quality: read.quality.slice(left, end),
      length: bases.length,
    });
  });
}

function project(read: Scored): UnmappedRead {
  return {
    id: read.id,
    ...(read.description === undefined ? {} : { description: read.description }),
    ...(read.lineNumber === undefined ? {} : { lineNumber: read.lineNumber }),
    sequence: read.sequence.slice(0),
    length: read.length,
    quality: read.quality.slice(0),
    qualityEncoding: read.qualityEncoding,
    sourceAlignment: {
      format: read.format,
      flag: read.flag,
      referenceSequence: read.referenceSequence,
      position: read.position,
      mappingQuality: read.mappingQuality,
      cigar: read.cigar,
    },
  };
}

/** Detach the two stored columns. The snapshot describes the input at this point. */
export function unmap(read: AlignmentRecord): Result.Result<UnmappedRead, Schema.SchemaError> {
  return Result.flatMap(scoredAlignment(read), (record) => {
    if (record.sequence.includes("=")) {
      return invalidSequence(
        `${record.id}: resolve '=' bases against the reference before unmapping`
      );
    }
    if ((record.flag & 4) !== 0) return Result.succeed(project(record));
    return Result.map(span(record.cigar, record.length), () => project(record));
  });
}
