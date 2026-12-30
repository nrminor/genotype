import { Match, Option, Predicate, Result, Schema, SchemaGetter, SchemaIssue } from "effect";

export const AlignmentFormat = Schema.Literals(["sam", "bam"]);
export const FastqFormat = Schema.Literal("fastq");
export const FastaFormat = Schema.Literal("fasta");

export const fastqPattern = { format: FastqFormat.literal } as const;
export const alignmentPattern = { format: Match.is(...AlignmentFormat.literals) };
export const hasAlignmentFormat = Schema.is(Schema.Struct({ format: AlignmentFormat }));

// Some sources supply absent metadata as explicit undefined. Omit the key
// on projection. Score presence is stricter and must never be normalized.
export function optionalMetadata<S extends Schema.String | Schema.Number>(field: S) {
  return Schema.optional(field).pipe(
    Schema.decodeTo(Schema.optionalKey(field), {
      decode: SchemaGetter.transformOptional(Option.filter(Predicate.isNotUndefined)),
      encode: SchemaGetter.passthrough(),
    })
  );
}

export function invalidSequence(message: string) {
  const issue = new SchemaIssue.InvalidValue({ message });
  return Result.fail(new Schema.SchemaError(issue));
}
