/**
 * Quality score binning for compression-friendly FASTQ workflows.
 *
 * See examples/README.md for how to run this example.
 *
 * Quality binning collapses many raw Phred values into a smaller number of
 * representative scores. That is a common lossy preprocessing step for reducing
 * FASTQ entropy before storage. GenoType exposes this through the same typed
 * `quality()` pipeline used for filtering and trimming, with accelerated quality
 * kernels used by the backend when available.
 */

import { FastqParser, FastqWriter, seqops } from "@genotype-ts/core";

const readsPath = "examples/data/reads.fastq";
const parser = new FastqParser({ qualityEncoding: "phred33" });
// Use a platform preset when you want the library's predefined boundaries.
const readsForPreset = parser.parseFile(readsPath);
const illumina = await seqops(readsForPreset).quality({ bins: 3, preset: "illumina" }).collect();

// Or set your own cutoff. Two bins take one boundary; five bins take four.
const readsForCutoff = parser.parseFile(readsPath);
const atQ20 = await seqops(readsForCutoff)
  .quality({ bins: 2, boundaries: [20] })
  .collect();

// Combine length filtering and custom binning when preparing reads for storage.
const binnedGzipPath = "examples/output/binned.fastq.gz";
const readsForExport = parser.parseFile(readsPath);
const binned = seqops(readsForExport)
  .filter({ minLength: 10 })
  .quality({ bins: 5, boundaries: [10, 20, 30, 35] });
const gzip = new FastqWriter({ compress: true });
await gzip.writeFile(binnedGzipPath, binned);

console.log(
  "Illumina preset:",
  illumina.map((read) => read.quality.toString())
);
console.log(
  "Custom Q20 boundary:",
  atQ20.map((read) => read.quality.toString())
);
