import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Predicate, Schema } from "effect";
import * as root from "@genotype-ts/core";
import { GenotypeString as RootGenotypeString, seqops } from "@genotype-ts/core";
import * as publicStrings from "@genotype-ts/core/genotype-string";
import * as constructors from "@genotype-ts/core/constructors";
import { FastqSequenceSchema, QualitySchema } from "@genotype-ts/core/types";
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

assert.ok(Predicate.isFunction(ops.writeCSV));
assert.ok(Predicate.isFunction(ops.writeTSV));

const rows = [];
for await (const row of ops.toTabular({
  columns: ["id", "sequence", "quality"] as const,
  header: false,
})) {
  rows.push([row.id, row.sequence, row.quality]);
}

assert.deepEqual(rows, [["r1", "ACGT", "!I#J"]]);

console.log("Installed tabular extension converted a public FASTQ record");

// These checks run against the packed package, not source aliases.
assert.equal(RootGenotypeString, publicStrings.GenotypeString);
assert.equal("genotypeStringInternal" in publicStrings, false);
assert.equal("genotypeStringInternal" in root, false);
assert.equal("FastqRecordSchema" in root, false);
assert.equal("FastqRecordSchema" in constructors, false);
const require = createRequire(import.meta.url);
assert.throws(() => require.resolve("@genotype-ts/core/internal/genotype-string"), {
  code: process.versions.bun ? "MODULE_NOT_FOUND" : "ERR_PACKAGE_PATH_NOT_EXPORTED",
});

const buffer = Buffer.from("aC");
const value = publicStrings.GenotypeString.fromBytes(buffer);
const record = createFastqRecord({
  id: "r/1",
  sequence: value,
  quality: "!I",
  qualityEncoding: "phred33",
});
buffer[0] = 88;
const exported = record.sequence.toBytes();
exported[1] = 88;
assert.deepEqual([...record.sequence.toBytes()], [97, 67]);
assert.equal(Object.getPrototypeOf(record.sequence), RootGenotypeString.prototype);
assert.equal(publicStrings.GenotypeString.fromString(value), value);

const stats = { length: 2, gcContent: 0.5, hasLowQuality: true };
const complete = {
  id: "r/1",
  sequence: value,
  quality: "!I",
  qualityEncoding: "phred33",
  format: "fastq",
  length: 2,
  stats,
};
const decoded = Schema.decodeUnknownSync(FastqSequenceSchema)(complete);
stats.gcContent = 1;
assert.deepEqual(decoded.stats, { length: 2, gcContent: 0.5 });
assert.notEqual(decoded.sequence, value);
const encoded = Schema.encodeSync(FastqSequenceSchema)(decoded);
assert.equal(encoded.format, "fastq");
assert.equal(encoded.length, 2);
assert.equal(Object.getPrototypeOf(encoded.sequence), RootGenotypeString.prototype);
assert.deepEqual(encoded.stats, { length: 2, gcContent: 0.5 });
assert.throws(() => Schema.decodeUnknownSync(FastqSequenceSchema)({ ...complete, length: 1 }));
assert.throws(() =>
  createFastqRecord({ id: "r", sequence: "A", quality: "\n", qualityEncoding: "phred33" })
);
assert.equal(Schema.decodeUnknownSync(QualitySchema)({ quality: ";", encoding: "solexa" }), ";");
assert.throws(() => Schema.encodeSync(QualitySchema)(";"));
console.log("Installed FASTQ schema, ownership, and package privacy checks passed");
