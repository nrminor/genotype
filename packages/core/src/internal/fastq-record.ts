import { Match, Option, Predicate, Schema, SchemaGetter, SchemaIssue } from "effect";
import type { FASTXSequence } from "@genotype-ts/core/types";
import { GenotypeString } from "./genotype-string";

export const QualityEncodingSchema = Schema.Literals(["phred33", "phred64", "solexa"]);
export type QualityEncoding = typeof QualityEncodingSchema.Type;

// Schema.instanceOf requires a public constructor; GenotypeString owns construction.
const isGenotypeString = (value: unknown): value is GenotypeString =>
  value instanceof GenotypeString;
const GenotypeStringSchema = Schema.declare(isGenotypeString);

const OwnedString = Schema.Union([Schema.String, GenotypeStringSchema]).pipe(
  Schema.decodeTo(GenotypeStringSchema, {
    decode: SchemaGetter.transform((value) =>
      Predicate.isString(value) ? GenotypeString.fromString(value) : value.slice(0)
    ),
    encode: SchemaGetter.passthrough(),
  })
);

const PositiveSafeInteger = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
);
const NonNegativeSafeInteger = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
);
const Description = Schema.optional(Schema.String).pipe(
  Schema.decodeTo(Schema.optionalKey(Schema.String), {
    decode: SchemaGetter.transformOptional(Option.filter(Predicate.isNotUndefined)),
    encode: SchemaGetter.passthrough(),
  })
);
const LineNumber = Schema.optional(PositiveSafeInteger).pipe(
  Schema.decodeTo(Schema.optionalKey(PositiveSafeInteger), {
    decode: SchemaGetter.transformOptional(Option.filter(Predicate.isNotUndefined)),
    encode: SchemaGetter.passthrough(),
  })
);

const SequenceStats = Schema.Struct({
  length: Schema.Number,
  gcContent: Schema.optionalKey(Schema.Number),
  hasAmbiguousBases: Schema.optionalKey(Schema.Boolean),
  hasGaps: Schema.optionalKey(Schema.Boolean),
});

// Structural output shape: intentional operation results can have an empty ID.
const RecordShape = Schema.Struct({
  id: Schema.String,
  sequence: GenotypeStringSchema,
  quality: GenotypeStringSchema,
  qualityEncoding: QualityEncodingSchema,
  description: Schema.optionalKey(Schema.String),
  lineNumber: Schema.optionalKey(PositiveSafeInteger),
  format: Schema.Literal("fastq"),
  length: NonNegativeSafeInteger,
  stats: Schema.optionalKey(SequenceStats),
});

export type FastqSequence = typeof RecordShape.Type;

type Scored = Pick<
  FastqSequence,
  "id" | "description" | "sequence" | "length" | "quality" | "qualityEncoding"
>;

function invalidRecord(): never {
  const issue = new SchemaIssue.InvalidValue({
    message: "Expected a sequence with both quality and qualityEncoding or neither",
  });
  throw new Schema.SchemaError(issue);
}

const invalidDescription = Predicate.not(Predicate.or(Predicate.isString, Predicate.isUndefined));
const sequenceFields = { id: Match.string, sequence: isGenotypeString, length: Match.number };
const withQuality = {
  ...sequenceFields,
  quality: isGenotypeString,
  qualityEncoding: Match.is(...QualityEncodingSchema.literals),
};

export const scoredRecord = Match.type<FASTXSequence & { readonly format?: string }>().pipe(
  Match.when({ description: invalidDescription }, invalidRecord),
  Match.when(withQuality, (record): Option.Option<Scored> => Option.some(record)),
  Match.whenOr(
    { format: Match.is("fastq", "sam", "bam") },
    { quality: Match.any },
    { qualityEncoding: Match.any },
    invalidRecord
  ),
  Match.when(sequenceFields, () => Option.none()),
  Match.orElse(invalidRecord)
);

export function formatFastqText(seq: Scored): string {
  const header = seq.description ? `@${seq.id} ${seq.description}` : `@${seq.id}`;
  return `${header}\n${seq.sequence}\n+\n${seq.quality}\n`;
}

function invalid(path: ReadonlyArray<string | number>, message: string): SchemaIssue.Issue {
  const issue = new SchemaIssue.InvalidValue({ message });
  return new SchemaIssue.Pointer(path, issue);
}

function malformedUnicodeIndex(value: string): number | undefined {
  // Unicode mode treats a valid surrogate pair as one code point outside this range.
  const index = value.search(/[\uD800-\uDFFF]/u);
  return index < 0 ? undefined : index;
}

const fieldTextIssue = Match.fn((field: "id" | "description", _value: string) => field).pipe(
  Match.when("id", (field, _selectedField, value): SchemaIssue.Issue | undefined => {
    const forbidden = value.search(/[\s\p{White_Space}\p{Cc}]/u);
    if (forbidden !== -1) {
      return invalid([field, forbidden], "Identifier must not contain whitespace or controls");
    }
    return undefined;
  }),
  Match.when("description", (field, _selectedField, value): SchemaIssue.Issue | undefined => {
    const forbidden = value.search(/[\0\r\n\u0085\u2028\u2029]/u);
    if (forbidden !== -1) {
      return invalid([field, forbidden], "Description must not contain NUL or line breaks");
    }
    return undefined;
  }),
  Match.exhaustive
);

function textIssue(value: string, field: "id" | "description"): SchemaIssue.Issue | undefined {
  const malformed = malformedUnicodeIndex(value);
  if (Predicate.isNotUndefined(malformed)) {
    return invalid([field, malformed], "Text contains an unpaired UTF-16 surrogate");
  }
  return fieldTextIssue(field, value);
}

const qualityMinimum = Match.type<QualityEncoding>().pipe(
  Match.when("phred33", () => 33),
  Match.when("phred64", () => 64),
  Match.when("solexa", () => 59),
  Match.exhaustive
);

function qualityIssue(
  quality: string | GenotypeString,
  encoding: QualityEncoding
): SchemaIssue.Issue | undefined {
  const minimum = qualityMinimum(encoding);
  for (let index = 0; index < quality.length; index++) {
    const code = quality.charCodeAt(index);
    if (code < minimum || code > 126) {
      return invalid(["quality", index], `Quality must be within ASCII ${minimum}..126`);
    }
  }
  return undefined;
}

function framingIssue(record: Scored): SchemaIssue.Issue | undefined {
  const idIssue = textIssue(record.id, "id");
  if (idIssue) return idIssue;
  if (Predicate.isNotUndefined(record.description)) {
    const descriptionIssue = textIssue(record.description, "description");
    if (descriptionIssue) return descriptionIssue;
  }
  if (record.sequence.length !== record.quality.length) {
    return invalid(["quality"], "Sequence and quality lengths differ");
  }
  if (record.length !== record.sequence.length) {
    return invalid(["length"], "Declared length differs from sequence length");
  }
  return undefined;
}

// Writers also receive operation outputs (including records with omitted names).
// Check the fields needed for framing, not every base and quality byte again.
export const fastqPackingIssue = Match.type<FastqSequence>().pipe(
  Match.when({ description: invalidDescription }, () => invalid(["description"], "Expected text")),
  Match.when({ ...withQuality, format: Match.is("fastq") }, framingIssue),
  Match.orElse(() => invalid([], "Expected a FASTQ record with both quality and qualityEncoding"))
);

/** Input-content policy, not a general validator for intentional operation outputs. */
export function firstFastqContentIssue(record: FastqSequence): SchemaIssue.Issue | undefined {
  if (record.id.length === 0) return invalid(["id"], "Identifier must not be empty");
  const issue = framingIssue(record);
  if (issue) return issue;
  for (let index = 0; index < record.sequence.length; index++) {
    const code = record.sequence.charCodeAt(index);
    if (code < 32 || code > 126) {
      return invalid(["sequence", index], "Sequence must contain printable ASCII (32..126)");
    }
  }
  return qualityIssue(record.quality, record.qualityEncoding);
}

const InputFields = Schema.Struct({
  id: Schema.String,
  sequence: OwnedString,
  quality: OwnedString,
  qualityEncoding: QualityEncodingSchema,
  description: Description,
  lineNumber: LineNumber,
});
const AdmittedInput = RecordShape.check(Schema.makeFilter(firstFastqContentIssue));

/** Private constructor codec shared with internal Effect ingress. */
export const FastqRecordSchema = InputFields.pipe(
  Schema.decodeTo(AdmittedInput, {
    decode: SchemaGetter.transform((fields) => ({
      ...fields,
      format: "fastq",
      length: fields.sequence.length,
    })),
    encode: SchemaGetter.transform(({ format, length, stats, ...fields }) => fields),
  })
);
export type FastqRecordInput = typeof FastqRecordSchema.Encoded;

/**
 * Complete external FASTQ input, including a checked declared length.
 * Use Effect Schema decoders; this is not an operation-output serializer.
 * Columns are owned copies. Encoding retains GenotypeString values, not JSON strings.
 */
export const FastqSequenceSchema = Schema.Struct({
  ...InputFields.fields,
  format: Schema.Literal("fastq"),
  length: NonNegativeSafeInteger,
  stats: Schema.optionalKey(SequenceStats),
}).pipe(Schema.decodeTo(AdmittedInput));

/** Decode quality text with its encoding; encoding a bare string is unsupported. */
export const QualitySchema = Schema.Struct({
  quality: Schema.String,
  encoding: QualityEncodingSchema,
})
  .check(Schema.makeFilter(({ quality, encoding }) => qualityIssue(quality, encoding)))
  .pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transform(({ quality }) => quality),
      encode: SchemaGetter.forbiddenEncoding,
    })
  );
