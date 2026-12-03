/**
 * Translate DNA into proteins with the code and input spans you choose.
 */

import { FastaParser, seqops } from "@genotype-ts/core";

const parser = new FastaParser();

// GGN and GGA both encode glycine. Deduplicate after translation to keep one
// representative per protein, not one per DNA sequence.
const codons = parser.parseString(
  ">degenerate\nATGGGNTCC\n>exact\nATGGGATCC\n>uncertain\nATGNNNTCC\n"
);
await seqops(codons)
  .translate()
  .unique({ by: "sequence" })
  .writeFasta("examples/output/protein-representatives.fasta");

// TGA is a stop in the standard code but encodes tryptophan in genetic code 2.
const codeSensitive = ">toy\nATGTGA\n";
const standardInput = parser.parseString(codeSensitive);
const standard = await seqops(standardInput)
  .translate({ geneticCode: 1, trimAtFirstStop: true })
  .collect();

const mitochondrialInput = parser.parseString(codeSensitive);
const mitochondrial = await seqops(mitochondrialInput)
  .translate({ geneticCode: 2, trimAtFirstStop: true })
  .collect();

console.log(
  "Standard code:",
  standard.map(({ sequence }) => sequence.toString())
);
console.log(
  "Vertebrate mitochondrial code:",
  mitochondrial.map(({ sequence }) => sequence.toString())
);

// When orientation isn't known, inspect both strands and carry the frame in
// each output ID so the resulting proteins remain distinguishable.
const unoriented = parser.parseString(">toy\nATGAAATAA\n");
await seqops(unoriented)
  .translate({ frames: [1, -1], trimAtFirstStop: true, includeFrameInId: true })
  .writeFasta("examples/output/translation-frames.fasta");

// Join two known spans in the specified order, then translate the result.
const segments = parser.parseString(">toy\nATGGGAAAATAA\n");
await seqops(segments)
  .subseq({ regions: ["1:6", "10:12"], concatenate: true })
  .translate({ trimAtFirstStop: true })
  .writeFasta("examples/output/translated-spans.fasta");
