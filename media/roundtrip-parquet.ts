/**
 * Round-trip sequence records through Apache Parquet.
 *
 * See examples/README.md for how to run this example.
 *
 * This example writes FASTA records to Parquet, reads them back through the
 * SeqOps extension, and continues with normal sequence operations. That is the
 * basic shape of a columnar storage workflow: parse biological sequence records,
 * move them into an analytics-friendly format, and still recover typed sequence
 * objects for downstream pipelines.
 *
 * After running this example, open DuckDB and summarize the exported contigs
 * without reparsing FASTA or reading the sequence column:
 *
 *   SELECT count(*) AS contigs, sum(length) AS total_bases, max(length) AS longest
 *   FROM read_parquet('examples/output/reference.parquet')
 *   WHERE length >= 30;
 *
 * The fixture returns 3 contigs, 135 total bases, and a longest contig of 64.
 */

import { FastaParser, FastqParser, seqops } from "@genotype-ts/core";
// The Parquet entry point registers both the Parquet and tabular methods.
import { fromParquet, readParquet } from "@genotype-ts/parquet";

const fastaPath = "examples/data/reference.fasta";
const parquetPath = "examples/output/reference.parquet";

const parser = new FastaParser();
const records = parser.parseFile(fastaPath);

// The write side is still an ordinary SeqOps pipeline. We filter sequence records
// and then hand the resulting stream to the Parquet extension.
await seqops(records).filter({ minLength: 20 }).writeParquet(parquetPath);

// The read side returns a SeqOps pipeline too, so data coming back from Parquet
// can immediately flow into normal sequence operations.
const recovered = await fromParquet(parquetPath).sort({ by: "length", order: "desc" }).collect();

console.table(recovered.map(({ id, length }) => ({ id, length })));

// For a FASTQ round trip, explicitly keep the fields needed to reconstruct
// the reads. Add length for analytics without having to parse sequences again.
const fastq = new FastqParser({ qualityEncoding: "phred33" });
const reads = fastq.parseString('@toy-0007 control, "blue"\nAAGC\n+\nI!HI\n');
const fastqPath = "examples/output/reads.parquet";

await seqops(reads)
  .toTabular({ columns: ["id", "description", "sequence", "quality", "length"], header: false })
  .writeParquet(fastqPath, { compression: "zstd" });

// Project just the columns an analytics pass needs.
const lengths = readParquet(fastqPath, { columns: ["id", "length"] });
console.table(await Array.fromAsync(lengths));

// Or recover all FASTQ fields and continue with the sequence DSL.
await fromParquet(fastqPath, { format: "fastq" })
  .filter({ minLength: 4 })
  .writeFastq("examples/output/restored.fastq");
