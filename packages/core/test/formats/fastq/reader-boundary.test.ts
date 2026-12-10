import { Effect, Layer, ManagedRuntime, Schema, SchemaIssue } from "effect";
import { expect, test, vi } from "vitest";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { BackendService } from "@genotype-ts/core/backend/common";
import { FastqParser } from "@genotype-ts/core/formats/fastq/parser";

const state = vi.hoisted<{ batches: FastqBatch[]; acquisitions: number; bytes: Uint8Array[] }>(
  () => ({ batches: [], acquisitions: 0, bytes: [] })
);
vi.mock("@genotype-ts/core/backend/service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@genotype-ts/core/backend/service")>();
  const layer = Layer.effect(
    BackendService,
    Effect.map(BackendService, (service) =>
      BackendService.of({
        ...service,
        createFastqReaderFromBytes: (bytes) => {
          state.acquisitions++;
          state.bytes.push(bytes);
          return Effect.succeed({
            readBatch: async () => state.batches.shift() ?? null,
            close: () => {},
          });
        },
      })
    )
  ).pipe(Layer.provide(BackendService.NullLayer));
  return { ...original, backendRuntime: ManagedRuntime.make(layer) };
});

function row(name: Uint8Array, quality: number): FastqBatch {
  return {
    count: 1,
    nameData: name,
    nameOffsets: new Uint32Array([0, name.length]),
    descriptionData: new Uint8Array(),
    descriptionOffsets: new Uint32Array([0, 0]),
    sequenceData: new Uint8Array([65]),
    sequenceOffsets: new Uint32Array([0, 1]),
    qualityData: new Uint8Array([quality]),
    qualityOffsets: new Uint32Array([0, 1]),
  };
}
function empty(): FastqBatch {
  return {
    count: 0,
    nameData: new Uint8Array(),
    nameOffsets: new Uint32Array([0]),
    descriptionData: new Uint8Array(),
    descriptionOffsets: new Uint32Array([0]),
    sequenceData: new Uint8Array(),
    sequenceOffsets: new Uint32Array([0]),
    qualityData: new Uint8Array(),
    qualityOffsets: new Uint32Array([0]),
  };
}

test.each([
  { name: new Uint8Array([98]), quality: 32, path: ["records", 1, "quality", 0] },
  { name: new Uint8Array([255]), quality: 33, path: ["records", 1, "id"] },
])("reader reports absolute row after empty batches: $path", async ({ name, quality, path }) => {
  state.batches = [empty(), row(new Uint8Array([97]), 33), empty(), row(name, quality)];
  const observed = [];
  let failure: unknown;
  try {
    for await (const record of new FastqParser().parseString("ignored")) observed.push(record);
  } catch (error) {
    failure = error;
  }
  expect(observed.map((r) => [r.id, r.qualityEncoding])).toEqual([["a", "phred33"]]);
  if (!Schema.isSchemaError(failure)) throw new Error(`Expected SchemaError, got ${failure}`);
  expect(SchemaIssue.makeFormatterStandardSchemaV1()(failure.issue).issues[0]?.path).toEqual(path);
});

test("reader reports absolute layout mismatch after an empty batch", async () => {
  const mismatch = row(new Uint8Array([98]), 33);
  mismatch.qualityData = new Uint8Array();
  mismatch.qualityOffsets = new Uint32Array([0, 0]);
  state.batches = [row(new Uint8Array([97]), 33), empty(), mismatch];
  let failure: unknown;
  try {
    for await (const _record of new FastqParser().parseString("ignored")) {
      /* consume */
    }
  } catch (error) {
    failure = error;
  }
  if (!Schema.isSchemaError(failure)) throw new Error(`Expected SchemaError, got ${failure}`);
  expect(SchemaIssue.makeFormatterStandardSchemaV1()(failure.issue).issues[0]?.path).toEqual([
    "records",
    1,
    "quality",
  ]);
});

test.each([
  { input: "@bad\ud800\nA\n+\n!\n", index: 4 },
  { input: "@good bad\udc00\nA\n+\n!\n", index: 9 },
])("lone surrogate is rejected before acquiring a reader", async ({ input, index }) => {
  state.acquisitions = 0;
  let failure: unknown;
  try {
    for await (const _record of new FastqParser().parseString(input)) {
      /* consume */
    }
  } catch (error) {
    failure = error;
  }
  if (!Schema.isSchemaError(failure)) throw new Error(`Expected SchemaError, got ${failure}`);
  expect(SchemaIssue.makeFormatterStandardSchemaV1()(failure.issue).issues[0]?.path).toEqual([
    "input",
    index,
  ]);
  expect(state.acquisitions).toBe(0);
});

test("valid surrogate pair reaches acquisition without replacement", async () => {
  state.acquisitions = 0;
  state.bytes = [];
  state.batches = [];
  const input = "@read😀 description😀\nA\n+\n!\n";
  for await (const _record of new FastqParser().parseString(input)) {
    /* consume */
  }
  expect(state.acquisitions).toBe(1);
  expect(state.bytes.map((bytes) => new TextDecoder().decode(bytes))).toEqual([input]);
});
