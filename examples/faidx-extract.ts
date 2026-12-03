/**
 * FASTA random access with a samtools-style .fai index.
 *
 * See examples/README.md for how to run this example.
 *
 * This example builds or loads a FASTA index and extracts named regions using
 * 1-based inclusive coordinates, the convention used by FASTA index tools. The
 * reversed coordinate example (`chr1:20-12`) asks GenoType for the reverse
 * complement of that interval rather than a forward-strand slice.
 */

import { FastaWriter, seqops } from "@genotype-ts/core";
import { Faidx } from "@genotype-ts/core/operations/faidx";

const fastaPath = "examples/data/reference.fasta";

const faidx = new Faidx(fastaPath, { updateIndex: true });
await faidx.init();

// Fetch one record for inspection, or stream a list of regions to a writer.
const reverse = await faidx.extract("chr1:20-12");
console.log("Reverse-complement interval:", reverse.sequence.toString());

const regions = ["chr1:1-16", "chr1:20-12", "chr2:-8", "amplicon_template:5-36"];
const slices = faidx.extractMany(regions);
const writer = new FastaWriter({ lineWidth: 60 });
await writer.writeFile("examples/output/regions.fasta", slices);

// When the names aren't known ahead of time, select indexed contigs by pattern.
// Stream the matches into another sequence pipeline and write gzip directly.
const chromosomes = faidx.extractByPattern(/^chr\d+$/);
await seqops(chromosomes)
  .filter({ minLength: 30 })
  .writeFasta("examples/output/chromosomes.fasta.gz", { compress: true, wrapWidth: 60 });
