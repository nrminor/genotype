/**
 * Typed k-mer windows and set operations.
 *
 * See examples/README.md for how to run this example.
 *
 * GenoType tracks the k-mer size in the TypeScript type (`KmerSequence<5>`,
 * `KmerSet<5>`, and so on). That means set operations can be constrained to
 * like-with-like comparisons while the runtime pipeline still behaves like a
 * normal streaming sequence workflow.
 */

import { FastaParser, seqops } from "@genotype-ts/core";

const fastaPath = "examples/data/reference.fasta";
const parser = new FastaParser();

// Generate typed 5-mer windows for chr1. `collectSet()` materializes those
// windows as a KmerSet<5>, preserving k at the type level for set operations.
const chromosomes = parser.parseFile(fastaPath);
const chr1Kmers = await seqops(chromosomes)
  .filter((record) => record.id === "chr1")
  .kmers(5)
  .collectSet();

// Build the comparable 5-mer set for the amplicon template. Because both sets
// are KmerSet<5>, TypeScript allows intersection and similarity calculations.
const templates = parser.parseFile(fastaPath);
const ampliconKmers = await seqops(templates)
  .filter((record) => record.id === "amplicon_template")
  .kmers(5)
  .collectSet();
const shared = chr1Kmers.intersection(ampliconKmers);
const jaccardSimilarity = chr1Kmers.jaccardSimilarity(ampliconKmers);
const jaccardSimilarityLabel = jaccardSimilarity.toFixed(3);

// Uncommenting the following shape in an editor would demonstrate the type
// guardrail: KmerSet<5> operations should not be mixed with KmerSet<6>.
// const records = parser.parseFile(fastaPath);
// const sixMers = await seqops(records).kmers(6).collectSet();
// chr1Kmers.intersection(sixMers);

// Use a step equal to the window size for adjacent, non-overlapping tiles.
// Unlike collectSet(), collect() preserves repeated windows and their positions.
const reference = parser.parseFile(fastaPath);
const tiles = await seqops(reference)
  .filter((record) => record.id === "chr1")
  .windows({ size: 8, step: 8 })
  .collect();

// A circular window can cross the end of a record and continue at its start.
const circular = parser.parseString(">circle\nAACG\n");
const acrossOrigin = await seqops(circular).windows({ size: 3, circular: true }).collect();

// A set difference gives distinct new sequences. Filtering the original stream
// against a background set keeps every occurrence and its window coordinates.
const novelTypes = ampliconKmers.difference(chr1Kmers);
const candidateRecords = parser.parseFile(fastaPath);
await seqops(candidateRecords)
  .filter((record) => record.id === "amplicon_template")
  .kmers(5)
  .filterBySet(chr1Kmers, { exclude: true })
  .writeFasta("examples/output/novel-kmer-occurrences.fasta");

console.log(`chr1 unique 5-mers: ${chr1Kmers.size}`);
console.log(`amplicon_template unique 5-mers: ${ampliconKmers.size}`);
console.log(`shared unique 5-mers: ${shared.size}`);
console.log(`Jaccard similarity: ${jaccardSimilarityLabel}`);
console.log(`Distinct 5-mers absent from chr1: ${novelTypes.size}`);
console.log(
  "Non-overlapping tiles:",
  tiles.map((tile) => tile.id)
);
console.log(
  "Circular 3-mers:",
  acrossOrigin.map(({ sequence }) => sequence.toString())
);

console.log("Example shared 5-mers:");
console.table(
  Iterator.from(shared)
    .take(5)
    .map(({ id, sequence }) => ({ id, kmer: sequence.toString() }))
    .toArray()
);
