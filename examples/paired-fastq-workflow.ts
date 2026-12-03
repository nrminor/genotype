/**
 * Paired-end FASTQ synchronization, interleaving, and overlap-aware merging.
 *
 * See examples/README.md for how to run this example.
 *
 * This example shows both halves of the paired-end story: a parser that validates
 * R1/R2 synchronization while streaming both files, and SeqOps pair operations
 * that can interleave reads or merge overlapping pairs into consensus reads.
 */

import { FastqParser, SeqOps, seqops } from "@genotype-ts/core";
import { PairedFastqParser } from "@genotype-ts/core/formats/fastq";

const r1Path = "examples/data/reads_R1.fastq";
const r2Path = "examples/data/reads_R2.fastq";

const parser = new PairedFastqParser({ checkPairSync: true, qualityEncoding: "phred33" });
// PairedFastqParser streams R1 and R2 together. With checkPairSync enabled, it
// validates that each read pair has matching IDs before yielding the pair.
// Materialize this small fixture so both examples can use the same pairs.
const pairs = await Array.fromAsync(parser.parseFiles(r1Path, r2Path));
const r1Reads = pairs.map(({ r1 }) => r1);
const r2Reads = pairs.map(({ r2 }) => r2);
console.log(
  "Verified pairs:",
  pairs.map(({ pairId }) => pairId)
);

// Interleaving is useful for tools that expect R1/R2/R1/R2 ordering in a single
// FASTQ stream while still keeping each read as its own FASTQ record.
// We already have arrays, so use SeqOps.from() rather than seqops(), which
// takes an async stream.
const reverseReads = SeqOps.from(r2Reads);
const interleavedReads = await SeqOps.from(r1Reads).interleavePairs(reverseReads).collect();
const interleavedIds = interleavedReads.map((read) => read.id);

console.log(`interleaved order: ${interleavedIds.join(" -> ")}`);

// Already have interleaved reads? Merge directly without splitting R1 and R2.
// Take two reads to preview the first complete pair.
const mergedInterleaved = await SeqOps.from(interleavedReads)
  .take(2)
  .mergePairs({ minOverlap: 10, onNoOverlap: "skip" })
  .collect();
console.log(
  "Merged from interleaved input:",
  mergedInterleaved.map(({ id }) => id)
);

// Merging is different from interleaving: overlapping mates are collapsed into a
// consensus read when their overlap passes the merge criteria. Try the first pair.
const firstForward = r1Reads.slice(0, 1);
const firstReverse = r2Reads.slice(0, 1);
const reverseMate = SeqOps.from(firstReverse);
const merged = await SeqOps.from(firstForward)
  .mergePairs(reverseMate, {
    minOverlap: 10,
    onNoOverlap: "keep",
  })
  .collect();

console.table(merged.map(({ id, length }) => ({ id, length })));

// When mates arrive out of order in one stream, match them by ID. The buffer
// is deliberately bounded; missing mates are errors rather than silent drops.
const fastq = new FastqParser({ qualityEncoding: "phred33" });
const scrambled = fastq.parseString(
  "@a/2\nTT\n+\nII\n@b/1\nCC\n+\nII\n@a/1\nAA\n+\nII\n@b/2\nGG\n+\nII\n"
);

await seqops(scrambled)
  .interleavePairs({ onUnpaired: "error", maxBufferSize: 10 })
  .writeFastq("examples/output/repaired-pairs.fastq");
