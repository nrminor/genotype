import assert from "node:assert/strict";
import { BackendService, backendRuntime, transformBatch } from "@genotype-ts/core/backend/service";
import type { TransformOp } from "@genotype-ts/core/backend/kernel-types";

const backend = await backendRuntime.runPromise(BackendService.useSync((service) => service.kind));
assert.equal(backend, "wasm");

const result = await transformBatch(
  new TextEncoder().encode("ACGT"),
  new Uint32Array([0, 4]),
  "Reverse" as TransformOp
);
const text = new TextDecoder().decode(result.data);

assert.equal(text, "TGCA");

console.log("Installed Node WASM selection and transform passed");
