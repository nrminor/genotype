import { Effect, Latch, Layer, ManagedRuntime, Schema, SchemaIssue, Stream } from "effect";
import { beforeEach, expect, test, vi } from "vitest";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { BackendService, type BatchLimits } from "@genotype-ts/core/backend/common";
import { FastqParser } from "@genotype-ts/core/formats/fastq/parser";
import { BackendBoundaryError } from "../../../src/internal/backend-errors";

const state = vi.hoisted<{
  batches: FastqBatch[];
  acquisitions: BatchLimits[];
  bytes: Uint8Array[];
  paths: string[];
  failure?: BackendBoundaryError;
  close: () => Promise<void>;
}>(() => ({
  batches: [],
  acquisitions: [],
  bytes: [],
  paths: [],
  close: async () => {},
}));

function readBatches(limits: BatchLimits, captureInput: () => void) {
  const open = Effect.sync(() => {
    state.acquisitions.push(limits);
    captureInput();
    const batches = Stream.fromIterable(state.batches);
    return state.failure ? Stream.concat(batches, Stream.fail(state.failure)) : batches;
  });
  return Stream.unwrap(Effect.acquireRelease(open, () => Effect.promise(state.close)));
}

vi.mock("@genotype-ts/core/backend/service", () => {
  const layer = Layer.effect(
    BackendService,
    Effect.map(BackendService, (service) =>
      BackendService.of({
        ...service,
        readFastqBatches: (path, limits) => readBatches(limits, () => state.paths.push(path)),
        readFastqBatchesFromBytes: (bytes, limits) =>
          readBatches(limits, () => state.bytes.push(bytes)),
      })
    )
  ).pipe(Layer.provide(BackendService.NullLayer));
  return { backendRuntime: ManagedRuntime.make(layer) };
});

beforeEach(() => {
  state.batches = [];
  state.acquisitions = [];
  state.bytes = [];
  state.paths = [];
  delete state.failure;
  state.close = async () => {};
});

async function consume(records: AsyncIterable<unknown>): Promise<void> {
  for await (const _record of records) {
    // Drive the ordinary iterator to completion.
  }
}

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

test.each([
  { name: new Uint8Array([98]), quality: 32, path: ["records", 1, "quality", 0] },
  { name: new Uint8Array([255]), quality: 33, path: ["records", 1, "id"] },
])("reader reports absolute record content issue: $path", async ({ name, quality, path }) => {
  state.batches = [row(new Uint8Array([97]), 33), row(name, quality)];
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

test("reader propagates a transport error unchanged and awaits release before rejecting", async () => {
  const failure = new BackendBoundaryError({
    method: "readFastqBatch",
    reason: "InvalidReply",
    cause: new Error("invalid packed offsets"),
  });
  state.failure = failure;
  const closing = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  state.close = () => {
    closing.openUnsafe();
    return Effect.runPromise(release.await);
  };

  let settled = false;
  const pending = consume(new FastqParser().parseString("ignored")).finally(() => {
    settled = true;
  });
  await Effect.runPromise(closing.await);
  try {
    expect(settled).toBe(false);
  } finally {
    release.openUnsafe();
  }
  await expect(pending).rejects.toBe(failure);
});

test("ordinary path iterator return waits for its reader and uses format limits", async () => {
  state.batches = [row(new Uint8Array([97]), 104)];
  const closing = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  state.close = () => {
    closing.openUnsafe();
    return Effect.runPromise(release.await);
  };

  const iterator = new FastqParser().parseFile("reads.fastq")[Symbol.asyncIterator]();
  const first = await iterator.next();
  expect(first).toMatchObject({ done: false, value: { id: "a", qualityEncoding: "phred64" } });
  expect(state.paths).toEqual(["reads.fastq"]);
  expect(state.acquisitions).toEqual([{ maxRecords: 4096, targetBytes: 8 * 1024 * 1024 }]);

  let settled = false;
  const returned = iterator.return?.().finally(() => {
    settled = true;
  });
  expect(returned).toBeDefined();
  await Effect.runPromise(closing.await);
  try {
    expect(settled).toBe(false);
  } finally {
    release.openUnsafe();
  }
  await expect(returned).resolves.toMatchObject({ done: true });
});

test.each([
  { input: "@bad\ud800\nA\n+\n!\n", index: 4 },
  { input: "@good bad\udc00\nA\n+\n!\n", index: 9 },
])("lone surrogate is rejected before acquiring a reader", async ({ input, index }) => {
  let failure: unknown;
  try {
    await consume(new FastqParser().parseString(input));
  } catch (error) {
    failure = error;
  }
  if (!Schema.isSchemaError(failure)) throw new Error(`Expected SchemaError, got ${failure}`);
  expect(SchemaIssue.makeFormatterStandardSchemaV1()(failure.issue).issues[0]?.path).toEqual([
    "input",
    index,
  ]);
  expect(state.acquisitions).toEqual([]);
});

test("valid surrogate pair reaches acquisition without replacement", async () => {
  const input = "@read😀 description😀\nA\n+\n!\n";
  await consume(new FastqParser().parseString(input));
  expect(state.acquisitions).toHaveLength(1);
  expect(state.bytes.map((bytes) => new TextDecoder().decode(bytes))).toEqual([input]);
});

test("a readable stream uses the byte reader and releases the input lock", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([12]));
      controller.enqueue(new Uint8Array([34]));
      controller.close();
    },
  });

  await consume(new FastqParser().parse(stream));

  expect(state.bytes).toEqual([new Uint8Array([12, 34])]);
  expect(stream.locked).toBe(false);
});
