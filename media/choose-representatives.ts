/**
 * Separate the duplicate key from the rule for choosing a representative.
 */

import { FastaParser, FastqParser, seqops } from "@genotype-ts/core";

const fastq = new FastqParser({ qualityEncoding: "phred33" });
const readsPath = "examples/data/reads.fastq";

// Keep the first occurrence of each exact sequence when input order matters.
const inOrder = fastq.parseFile(readsPath);
await seqops(inOrder)
  .rmdup({ by: "sequence", exact: true })
  .writeFastq("examples/output/first-observations.fastq");

// When duplicate reads disagree in quality, keep the highest-mean-quality
// observation for each sequence instead of keeping whichever arrived first.
const observations = fastq.parseFile(readsPath);
await seqops(observations)
  .unique({ by: "sequence", conflictResolution: "highest-quality" })
  .writeFastq("examples/output/best-observations.fastq");

// If IDs identify alternative candidates, choose the longest record per ID.
const fasta = new FastaParser();
const candidates = fasta.parseString(">candidate\nAC\n>candidate\nACGT\n>other\nTTAA\n");
await seqops(candidates)
  .unique({ by: "id", conflictResolution: "longest" })
  .writeFasta("examples/output/longest-candidates.fasta");

// Control subtraction is not deduplication. Drop every occurrence of an exact
// control sequence, but keep both observations of the other sequence.
const controls = fasta.parseString(">control\nAAAA\n");
const controlSet = await seqops(controls).collectSet();
const mixture = fastq.parseString(
  "@control\nAAAA\n+\nIIII\n@x\nCCCG\n+\nIIII\n@y\nCCCG\n+\nHHHH\n"
);

await seqops(mixture)
  .filterBySet(controlSet, { exclude: true })
  .writeFastq("examples/output/without-controls.fastq");
