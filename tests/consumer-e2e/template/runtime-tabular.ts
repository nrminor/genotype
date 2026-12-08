import assert from "node:assert/strict";
import { seqops } from "@genotype-ts/core";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import "@genotype-ts/tabular";

async function* reads() {
  yield createFastqRecord({
    id: "r1",
    sequence: "ACGT",
    quality: "!I#J",
    qualityEncoding: "phred33",
  });
}

const ops = seqops(reads());

assert.equal(typeof ops.writeCSV, "function");
assert.equal(typeof ops.writeTSV, "function");

const rows = [];
for await (const row of ops.toTabular({
  columns: ["id", "sequence", "quality"] as const,
  header: false,
})) {
  rows.push([row.id, row.sequence, row.quality]);
}

assert.deepEqual(rows, [["r1", "ACGT", "!I#J"]]);

console.log("Installed tabular extension converted a public FASTQ record");
