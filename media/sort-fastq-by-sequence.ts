/**
 * Sort FASTQ by the key and storage strategy your workflow needs.
 *
 * See examples/README.md for how to run this example.
 *
 * Sorting FASTQ by raw sequence is useful before compression or duplicate-aware
 * review because matching sequences become adjacent while qualities and IDs
 * are preserved. The native external sorter uses Spillover to write and merge
 * sorted runs on disk: https://github.com/nrminor/spillover
 */

import { FastqParser, seqops } from "@genotype-ts/core";

const readsPath = "examples/data/reads.fastq";
const parser = new FastqParser({ qualityEncoding: "phred33" });

// A small input: sort by raw sequence bytes, then quality bytes. Keep all reads.
const reads = parser.parseFile(readsPath);
const bySequence = await seqops(reads).sort({ mode: "memory" }).collect();

// Reviewing read quality: put the highest mean Phred scores first.
const readsForReview = parser.parseFile(readsPath);
const byQuality = await seqops(readsForReview)
  .sort({ by: "quality", order: "desc", mode: "memory" })
  .collect();

// Too large for RAM: spill runs to disk and keep the first record in each
// adjacent equal-sequence group. Write output without collecting it into an array.
const readsForDedup = parser.parseFile(readsPath);
await seqops(readsForDedup)
  .sort({ mode: "external", memoryBudget: 64 * 1024 * 1024, dedup: "sequence" })
  .writeFastq("examples/output/deduplicated.fastq");

// A packed Illumina key uses a different ordering from raw bytes. These spill
// codecs preserve the sequence and name; quality stays raw by default.
const readsForPacking = parser.parseFile(readsPath);
await seqops(readsForPacking)
  .sort({
    by: "sequence-illumina",
    mode: "external",
    codec: { sequence: "two-bit-exact", name: "split" },
  })
  .writeFastq("examples/output/packed-order.fastq");

console.log(
  "By sequence:",
  bySequence.map((read) => read.id)
);
console.log(
  "By mean Phred score:",
  byQuality.map((read) => read.id)
);
