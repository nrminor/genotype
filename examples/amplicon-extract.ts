/**
 * Primer-pair amplicon extraction from FASTA records.
 *
 * See examples/README.md for how to run this example.
 *
 * This example searches synthetic templates for a forward primer and the
 * reverse-complement binding site of a reverse primer. It shows both the simple
 * "give me the inner amplicon" workflow and a more annotated workflow with
 * primer flanks, canonical orientation checks, mismatch reporting, and windowed
 * search for long reads.
 */

import { FastaParser, primer, seqops } from "@genotype-ts/core";

const fastaPath = "examples/data/reference.fasta";

// `primer.literal()` validates literal primer strings at compile time. It also
// accepts IUPAC ambiguity codes, which are common in real primer designs.
// Try changing one of these to a 9 bp primer or a sequence containing `Z` in an
// editor and TypeScript will object before the script runs.
const forwardPrimer = primer.literal("ACGTACGTTN");
const exactReversePrimer = primer.literal("ACGTACGTTT");
const nearMatchReversePrimer = primer.literal("ACGTACGTTA");

const parser = new FastaParser();

// The simple form emits the inner amplified region: primers are used for
// detection, but the returned sequence excludes the primers themselves.
const templates = parser.parseFile(fastaPath);
await seqops(templates)
  .filter((record) => record.id === "amplicon_template")
  .amplicon({
    forwardPrimer,
    reversePrimer: exactReversePrimer,
    maxMismatches: 0,
  })
  .writeFasta("examples/output/inner-amplicons.fasta");

// Keep primer flanks, report mismatches and orientation, and limit the
// search to the ends of each template.
const longReadTemplates = parser.parseFile(fastaPath);
await seqops(longReadTemplates)
  .filter((record) => record.id === "amplicon_template")
  .amplicon({
    forwardPrimer,
    reversePrimer: nearMatchReversePrimer,
    canonical: true,
    flanking: true,
    maxMismatches: 1,
    outputMismatches: true,
    searchWindow: { forward: 40, reverse: 40 },
  })
  .writeFasta("examples/output/annotated-amplicons.fasta");
