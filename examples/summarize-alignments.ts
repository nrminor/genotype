/**
 * Summarize SAM/BAM alignment records.
 *
 * See examples/README.md for how to run this example.
 *
 * The fixture is SAM so that the example data stays readable in version control,
 * but the same AlignmentParser is intended for BAM inputs as well. Alignment
 * records also flow through SeqOps, so you can combine mapping-specific filters
 * with normal sequence operations.
 */

import { AlignmentParser, SeqOps } from "@genotype-ts/core";

const samPath = "examples/data/alignments.sam";

const parser = new AlignmentParser();

// Parse this small fixture once so we can run several queries over its records.
// seqops() takes an async stream; SeqOps.from() starts the same fluent pipeline
// from an array. Use SeqOps.from() here to reuse the collected alignments.
const input = parser.parseFile(samPath);
const alignments = await Array.fromAsync(input);

// Alignment filters understand SAM flags. Here we exclude flag 0x4, the standard
// SAM bit for an unmapped read.
const mappedRecords = await SeqOps.from(alignments).filter({ excludeFlags: 0x4 }).collect();

// Combine a flag filter with a mapping-quality threshold to keep reads that are
// both mapped and confidently placed.
const highConfidenceMappings = await SeqOps.from(alignments)
  .filter({ excludeFlags: 0x4, minMapQ: 30 })
  .collect();

// Filter by reference sequence when you only care about one chromosome/contig.
const chr1Count = await SeqOps.from(mappedRecords).filter({ referenceSequence: "chr1" }).count();

// Region filters use familiar "reference:start-end" coordinates for simple
// interval-style queries. The span is estimated from read length, not CIGAR.
const regionCount = await SeqOps.from(mappedRecords).filter({ region: "chr1:25-40" }).count();

// Alignment records are still sequence records, so predicate filters work too.
// Here we pick out reads whose CIGAR string contains a soft-clip operation.
const softClippedReads = await SeqOps.from(alignments)
  .filter((record) => record.cigar.includes("S"))
  .collect();

// Alignment-aware transforms can normalize those records. This trims soft-clipped
// bases from the sequence/quality strings and updates the CIGAR string.
// The earlier collect() gave us an array for the before/after comparison.
// SeqOps.from() starts a new chain from that array.
const trimmedSoftClips = await SeqOps.from(softClippedReads)
  .transform({ trimSoftClips: true })
  .collect();

// Reuse the high-confidence subset for a sequence-only export.
// FASTQ preserves bases and qualities, not the SAM alignment metadata.
await SeqOps.from(highConfidenceMappings)
  .transform({ trimSoftClips: true })
  .writeFastq("examples/output/high-confidence-reads.fastq");

const byReference = Map.groupBy(mappedRecords, (record) => record.referenceSequence);

console.log(`Total records: ${alignments.length}`);
console.log(`Mapped records: ${mappedRecords.length}`);
console.log(`High-confidence mappings (MAPQ >= 30): ${highConfidenceMappings.length}`);
console.log(`chr1 mappings: ${chr1Count}`);
console.log(`Reads overlapping chr1:25-40: ${regionCount}`);

console.log("Records by reference:");
console.table(
  byReference
    .entries()
    .map(([reference, records]) => ({ reference, count: records.length }))
    .toArray()
);

console.log("Soft-clip trimming:");
console.table(
  trimmedSoftClips.map(({ id, cigar }, index) => ({
    id,
    before: softClippedReads[index]?.cigar,
    after: cigar,
  }))
);
