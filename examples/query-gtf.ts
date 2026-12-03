/**
 * Type-safe GTF parsing and biological feature queries.
 *
 * See examples/README.md for how to run this example.
 *
 * This example parses a small GENCODE-like annotation and queries it by feature
 * type, chromosome, genomic region, and normalized gene biotype. The query
 * builder constrains feature names, human chromosome names, and region strings
 * with TypeScript types, so common annotation-query typos are caught early.
 */

import { readFile } from "node:fs/promises";
import { FastaParser, seqops } from "@genotype-ts/core";
import { GtfParser, GtfQueryBuilder, queryGtf } from "@genotype-ts/core/formats/gtf";

const gtfPath = "examples/data/annotations.gtf";
const gtfText = await readFile(gtfPath, "utf8");

const parser = new GtfParser({ normalizeAttributes: true, detectDatabaseVariant: true });

// Start with parsed features when the annotation is already on disk.
const features = parser.parseFile(gtfPath);
const proteinCodingGenes = await new GtfQueryBuilder(features)
  .filterByFeature("gene")
  .filterByGeneType("protein_coding")
  .collect();

// Or query existing text. Region matching keeps features fully inside the span.
const chr1ExonsInRegion = await queryGtf(parser)
  .from(gtfText)
  .filterByChromosome("chr1")
  .filterByRegion("chr1:1-64")
  .filterByFeature("exon")
  .collect();

// Use the selected annotations as coordinates for individual FASTA slices.
const fasta = new FastaParser();
const reference = fasta.parseFile("examples/data/reference.fasta");
await seqops(reference)
  .subseq({ gtfFeatures: chr1ExonsInRegion, featureType: "exon", includeCoordinates: true })
  .writeFasta("examples/output/chr1-exons.fasta");

console.log(`Protein-coding genes: ${proteinCodingGenes.length}`);
console.table(
  proteinCodingGenes.map(({ attributes, seqname, start, end }) => ({
    gene: attributes.gene_name ?? attributes.gene_id,
    region: `${seqname}:${start}-${end}`,
  }))
);

console.log(`chr1 exons in chr1:1-64: ${chr1ExonsInRegion.length}`);
console.table(
  chr1ExonsInRegion.map(({ attributes, start, end }) => ({
    transcript: attributes.transcript_id,
    exon: attributes.exon_number,
    region: `${start}-${end}`,
  }))
);
