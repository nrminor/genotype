/**
 * Global FASTQ sorting by sequence content.
 *
 * Run from the repository root after the native module has been built:
 *
 *   bun run build:native:dev
 *   bun examples/sort-fastq-by-sequence.ts
 *
 * Sorting FASTQ by raw sequence is useful before compression or duplicate-aware
 * review because matching sequences become adjacent while qualities and IDs
 * are preserved. `sort()` orders by raw sequence bytes, then quality bytes,
 * retaining duplicates. Use `sort({ dedup: "sequence" })` to retain the first
 * sorted record in each adjacent group instead.
 */

import { FastqParser, seqops } from "@genotype/core";
import type { FastqSequence } from "@genotype/core/types";

const readsPath = "examples/data/reads.fastq";
const parser = new FastqParser({ qualityEncoding: "phred33" });

const sorted = await seqops(parser.parseFile(readsPath)).sort().collect();

for (const read of sorted as FastqSequence[]) {
  const sequence = read.sequence.toString();
  const quality = read.quality.toString();

  console.log(`${sequence}\t${read.id}\t${quality}`);
}
