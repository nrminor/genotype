/**
 * Convert FASTA records to a tabular summary.
 *
 * See examples/README.md for how to run this example.
 *
 * This example mirrors the common `seqkit fx2tab` workflow: parse FASTA,
 * calculate sequence-level fields, and choose TSV for inspection, CSV for
 * exchange, or Parquet for columnar analytics.
 *
 * After running this example, query the metrics directly with DuckDB:
 *
 *   SELECT id, length, round(gc, 1) AS gc_pct
 *   FROM read_parquet('examples/output/sequence-metrics.parquet')
 *   WHERE length >= 30 AND gc > 50
 *   ORDER BY gc DESC;
 *
 * The fixture returns amplicon_template: 39 bases, 56.4% GC.
 */

import { FastaParser, seqops } from "@genotype-ts/core";
import "@genotype-ts/parquet"; // Registers writeParquet() on tabular pipelines.
import { fx2tab } from "@genotype-ts/tabular";

const fastaPath = "examples/data/reference.fasta";
const parser = new FastaParser();

// Project TSV rows as an async iterable. Collect this tiny fixture for display.
const records = parser.parseFile(fastaPath);
const rows = fx2tab(records, {
  columns: ["id", "length", "gc", "alphabet"] as const,
  precision: 1,
});

const tsv = await Array.fromAsync(rows, (row) => row.__raw);
console.log(tsv.join("\n"));

// Or keep the table fluent: measure base entropy, filter low-entropy records,
// and write CSV. This measures individual base frequencies, not local order.
const compositionFixture =
  ">blocks\nAAAACCCCGGGGTTTT\n>repeat\nACGTACGTACGTACGT\n>low_entropy\nAAAAAAAAAAAAAAAC\n";
const composition = parser.parseString(compositionFixture);

await seqops(composition)
  .toTabular({ columns: ["id", "length", "gc", "entropy"] as const, header: false })
  .filter(({ entropy }) => entropy !== null && entropy >= 1.5)
  .writeCSV("examples/output/entropy.csv");

// The first two records have the same base entropy, but different adjacent
// pairs. Make a decision in table space, then return to sequence operations.
const sameComposition = parser.parseString(compositionFixture);
const selected = seqops(sameComposition)
  .toTabular({ columns: ["id", "sequence", "entropy", "complexity"] as const, header: false })
  .filter(({ entropy, complexity }) => entropy !== null && entropy >= 1.5 && complexity >= 40)
  .toSequences();

await seqops(selected).writeFasta("examples/output/less-repetitive.fasta");

// Export numeric metrics to Parquet so SQL can query them without parsing FASTA.
const metricsInput = parser.parseFile(fastaPath);
await seqops(metricsInput)
  .toTabular({ columns: ["id", "length", "gc", "entropy"], header: false })
  .writeParquet("examples/output/sequence-metrics.parquet", { compression: "zstd" });
