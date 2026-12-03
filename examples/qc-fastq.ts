/**
 * FASTQ quality control with a small Illumina-like fixture.
 *
 * See examples/README.md for how to run this example.
 *
 * This example parses FASTQ records, trims low-quality tails, rejects reads
 * with ambiguous bases, and reports a compact QC summary. Quality filtering and
 * trimming go through GenoType's backend quality path, which can use accelerated
 * kernels when a native or WASM backend is available.
 */

import { calculateAverageQuality, FastqParser, seqops } from "@genotype-ts/core";

const readsPath = "examples/data/reads.fastq";

const parser = new FastqParser({ qualityEncoding: "phred33" });
const reads = parser.parseFile(readsPath);

// This is the core QC pipeline: trim low-quality tails first, then discard reads
// that are too short or contain ambiguous bases after trimming.
const passingReads = await seqops(reads)
  // Trim low-quality sequence from read ends before length filtering.
  .quality({ trim: true, trimThreshold: 20, trimWindow: 4 })
  // Keep reads long enough for downstream mapping and reject ambiguous bases.
  .filter({ minLength: 10, hasAmbiguous: false })
  .collect();

console.table(
  passingReads.map(({ id, length, quality, qualityEncoding }) => ({
    id,
    length,
    meanQ: calculateAverageQuality(quality, qualityEncoding).toFixed(1),
  }))
);

// For a QC report without changing the reads, set a mean-quality threshold
// and summarize the records that pass instead of collecting them.
const untrimmed = parser.parseFile(readsPath);
const report = await seqops(untrimmed)
  .quality({ minScore: 30 })
  .filter({ minLength: 10 })
  .stats({ detailed: true });

console.log(`Untrimmed reads passing QC: ${report.numSequences}`);

// The same mean Phred score can hide very different error probabilities.
// Compare Q0/Q40 with Q20/Q20; both average Q20.
const uneven = parser.parseString("@uneven\nAC\n+\n!I\n");
const even = parser.parseString("@even\nAC\n+\n55\n");
const unevenStats = await seqops(uneven).stats({ includeQuality: true });
const evenStats = await seqops(even).stats({ includeQuality: true });
console.log("Mean error rates:", [unevenStats.meanErrorRate, evenStats.meanErrorRate]);
