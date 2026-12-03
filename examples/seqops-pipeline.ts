/**
 * Introducing SeqOps, GenoType's fluent sequence pipeline.
 *
 * See examples/README.md for how to run this example.
 *
 * SeqOps is the class behind GenoType's core DSL. It wraps any sequence stream
 * and lets you describe a pipeline as a chain of biological operations: clean,
 * grep, filter, transform, sort, write, collect, and more.
 *
 * The important idea is that each chain step returns another SeqOps pipeline.
 * Nothing has to become an array until you call a terminal operation such as
 * `collect()`, `count()`, `writeFasta()`, or `writeFastq()`.
 */

import { FastaParser, seqops } from "@genotype-ts/core";

const fastaPath = "examples/data/reference.fasta";
const parser = new FastaParser();

const records = parser.parseFile(fastaPath);
const selected = await seqops(records)
  // `seqops()` turns any sequence stream into a fluent, typed pipeline.
  .clean({ trimWhitespace: true, removeGaps: true })
  // Keep chromosome-like records while dropping the amplicon control template.
  .grep({ pattern: /^chr/, target: "id" })
  .filter({ minLength: 30 })
  .transform({ upperCase: true })
  .sort({ by: "length", order: "desc" })
  // `collect()` is where the lazy pipeline is finally materialized into an array.
  .collect();

console.table(
  selected.map(({ id, length, sequence }) => ({
    id,
    length,
    preview: sequence.toString().slice(0, 12),
  }))
);

// Or keep the output streaming: choose an exact deduplication policy and write
// directly to FASTA instead of collecting the records.
const exportRecords = parser.parseString(">original\na-cgt\n>duplicate\nACGT\n>other\nTTAA\n");
await seqops(exportRecords)
  .clean({ trimWhitespace: true, removeGaps: true })
  .transform({ upperCase: true })
  .rmdup({ by: "sequence", caseSensitive: false, exact: true })
  .writeFasta("examples/output/cleaned.fasta");

// For reproducible work files, sample across the input rather than always
// taking the first records. Split the selected records into one-record files.
const reference = parser.parseFile(fastaPath);
await seqops(reference)
  .sample({ n: 2, strategy: "reservoir", seed: 42 })
  .splitBySize(1, "examples/output/sample");
