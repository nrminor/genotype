import assert from "node:assert/strict";
import { seqops } from "@genotype-ts/core";
import { BackendService, backendRuntime } from "@genotype-ts/core/backend/service";
import { createFastqRecord } from "@genotype-ts/core/constructors";

const backend = await backendRuntime.runPromise(BackendService.useSync((service) => service.kind));
assert.equal(backend, "wasm");

async function* reads() {
  yield createFastqRecord({
    id: "r1",
    sequence: "AACG",
    quality: "!I#J",
    qualityEncoding: "phred33",
  });
}

const rows = await seqops(reads()).transform({ complement: true }).collect();
assert.deepEqual(
  rows.map((row) => [row.id, row.sequence.toString(), row.quality.toString(), row.length]),
  [["r1", "TTGC", "!I#J", 4]]
);

console.log("Installed Node WASM selection and ordinary FASTQ transform passed");
