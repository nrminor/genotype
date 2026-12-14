import { readFile } from "node:fs/promises";
import { Cause, Effect, Exit, Fiber, Latch, Schema, Stream } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import {
  BackendIOError,
  BackendService,
  BackendUnavailableError,
  BatchLimits,
  FastqWriteOptions,
} from "@genotype-ts/core/backend/common";
import { TransformOp } from "@genotype-ts/core/backend/kernel-types";
import { makeWasmLayer, WasmInitializationError } from "@genotype-ts/core/backend/wasm";
import { BackendBoundaryError, IODiagnostics } from "@genotype-ts/core/internal/backend-errors";
import {
  TransformResult,
  WasmFastqBatch,
  WasmFastqReader,
  WasmFastqWriter,
} from "@genotype-ts/engine-wasm";

const layer = makeWasmLayer(() =>
  readFile(new URL("../../../../../crates/wasm-adapter/pkg/genotype_wasm_bg.wasm", import.meta.url))
);
const encoder = new TextEncoder();
const firstRead = "@a first\nAC\n+\n!I\n";
const secondRead = "@b second\nGT\n+\nI!\n";
const bytes = encoder.encode(firstRead + secondRead);
const limits = BatchLimits.make({ maxRecords: 1, targetBytes: 1024 });
const writeOptions = FastqWriteOptions.make({ compress: false });

afterEach(() => vi.restoreAllMocks());

test("WASM initialization retains an unreadable rejection without inspecting it", async () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const broken = makeWasmLayer(() => Promise.reject(proxy));
  const failure = await Effect.runPromise(Effect.flip(Effect.provide(BackendService, broken)));
  expect(Schema.is(WasmInitializationError)(failure)).toBe(true);
  expect(failure.cause === proxy).toBe(true);
});

function packedRow(name: string, description: string, sequence: string, quality: string) {
  return {
    count: 1,
    nameData: encoder.encode(name),
    nameOffsets: new Uint32Array([0, name.length]),
    descriptionData: encoder.encode(description),
    descriptionOffsets: new Uint32Array([0, description.length]),
    sequenceData: encoder.encode(sequence),
    sequenceOffsets: new Uint32Array([0, sequence.length]),
    qualityData: encoder.encode(quality),
    qualityOffsets: new Uint32Array([0, quality.length]),
  };
}

const expectedRows = [
  packedRow("a", "first", "AC", "!I"),
  packedRow("b", "second", "GT", "I!"),
] as const;

test.each([
  { mode: "early take", take: 1, batches: 1, pulls: 1 },
  { mode: "exact take", take: 2, batches: 2, pulls: 2 },
  { mode: "EOF", take: undefined, batches: 2, pulls: 3 },
])("repeated consumption frees each WASM reader and batch at $mode", async (row) => {
  const read = vi.spyOn(WasmFastqReader.prototype, "read_batch");
  const freeReader = vi.spyOn(WasmFastqReader.prototype, "free");
  const freeBatch = vi.spyOn(WasmFastqBatch.prototype, "free");

  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    const reads = backend.readFastqBatchesFromBytes(bytes, limits);
    const selected = row.take === undefined ? reads : Stream.take(reads, row.take);
    const first = yield* Stream.runCollect(selected);
    const second = yield* Stream.runCollect(selected);
    return [first, second];
  });

  const retained = await Effect.runPromise(Effect.provide(program, layer));
  const expected = expectedRows.slice(0, row.batches);
  expect(retained).toStrictEqual([expected, expected]);
  expect(read).toHaveBeenCalledTimes(2 * row.pulls);
  expect(freeReader).toHaveBeenCalledTimes(2);
  expect(new Set(freeReader.mock.contexts).size).toBe(2);
  expect(freeBatch).toHaveBeenCalledTimes(2 * row.batches);
  expect(new Set(freeBatch.mock.contexts).size).toBe(2 * row.batches);
});

test("breaking the stock async iterator frees its WASM reader before the loop exits", async () => {
  const read = vi.spyOn(WasmFastqReader.prototype, "read_batch");
  const freeReader = vi.spyOn(WasmFastqReader.prototype, "free");
  const freeBatch = vi.spyOn(WasmFastqBatch.prototype, "free");
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    return Stream.toAsyncIterable(backend.readFastqBatchesFromBytes(bytes, limits));
  });

  const reads = await Effect.runPromise(Effect.provide(program, layer));
  const retained = [];
  for await (const batch of reads) {
    retained.push(batch);
    break;
  }
  expect(retained).toStrictEqual(expectedRows.slice(0, 1));
  expect(read).toHaveBeenCalledExactlyOnceWith(1, limits.targetBytes);
  expect(freeBatch).toHaveBeenCalledTimes(1);
  expect(freeReader).toHaveBeenCalledTimes(1);
});

test("a real WASM read failure keeps the binding exception and releases ownership", async () => {
  const read = vi.spyOn(WasmFastqReader.prototype, "read_batch");
  const freeReader = vi.spyOn(WasmFastqReader.prototype, "free");
  const freeBatch = vi.spyOn(WasmFastqBatch.prototype, "free");
  const truncated = encoder.encode(firstRead + "@truncated\nAC\n");
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    return yield* Stream.runDrain(backend.readFastqBatchesFromBytes(truncated, limits));
  });

  const failure = await Effect.runPromise(Effect.flip(Effect.provide(program, layer)));
  if (!Schema.is(BackendIOError)(failure))
    throw new Error("Expected BackendIOError", { cause: failure });
  expect(failure.method).toBe("readBatch");
  expect(IODiagnostics.guards.Reported(failure.diagnostics)).toBe(true);
  expect(failure.diagnostics).toMatchObject({ kind: "UnexpectedEof", rawOsCode: null });
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.results[1]?.type).toBe("throw");
  expect(failure.cause).toBe(read.mock.results[1]?.value);
  expect(freeBatch).toHaveBeenCalledTimes(1);
  expect(freeReader).toHaveBeenCalledTimes(1);
});

test("a non-wrapper reply is rejected without attempting a nonexistent free", async () => {
  const malformed = { count: 0 };
  // @ts-expect-error Fault injection: the generated binding returned a plain object.
  vi.spyOn(WasmFastqReader.prototype, "read_batch").mockReturnValueOnce(malformed);
  const free = vi.spyOn(WasmFastqReader.prototype, "free");
  const run = BackendService.use((backend) =>
    Stream.runDrain(backend.readFastqBatchesFromBytes(bytes, limits))
  );
  const failure = await Effect.runPromise(Effect.flip(Effect.provide(run, layer)));
  if (!Schema.is(BackendBoundaryError)(failure)) throw failure;
  expect(failure.reason).toBe("InvalidReply");
  expect(failure.cause).toBe(malformed);
  expect(free).toHaveBeenCalledOnce();
});

test("a corrupt getter on a real WASM batch yields InvalidReply and still frees the batch", async () => {
  const read = vi.spyOn(WasmFastqReader.prototype, "read_batch");
  const freeReader = vi.spyOn(WasmFastqReader.prototype, "free");
  const freeBatch = vi.spyOn(WasmFastqBatch.prototype, "free");
  vi.spyOn(WasmFastqBatch.prototype, "sequence_offsets", "get").mockReturnValue(
    new Uint32Array([0, 3])
  );
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    return yield* Stream.runDrain(backend.readFastqBatchesFromBytes(bytes, limits));
  });

  const failure = await Effect.runPromise(Effect.flip(Effect.provide(program, layer)));
  if (!Schema.is(BackendBoundaryError)(failure)) {
    throw new Error("Expected BackendBoundaryError", { cause: failure });
  }
  expect(failure).toMatchObject({ method: "readBatch", reason: "InvalidReply" });
  expect(freeBatch).toHaveBeenCalledTimes(1);
  expect(freeReader).toHaveBeenCalledTimes(1);
  expect(freeBatch.mock.contexts[0]).toBe(read.mock.results[0]?.value);
  expect(failure.cause).toBe(freeBatch.mock.contexts[0]);
});

test("transform frees its WASM result and returns detached columns", async () => {
  const free = vi.spyOn(TransformResult.prototype, "free");
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    const input = encoder.encode("AC");
    const offsets = new Uint32Array([0, 2]);
    return yield* backend.transformBatch(input, offsets, TransformOp.Reverse);
  });

  const result = await Effect.runPromise(Effect.provide(program, layer));
  expect(free).toHaveBeenCalledTimes(1);
  expect(result).toStrictEqual({
    data: encoder.encode("CA"),
    offsets: new Uint32Array([0, 2]),
  });
});

test("a malformed WASM transform result is freed and retained as the boundary cause", async () => {
  const free = vi.spyOn(TransformResult.prototype, "free");
  vi.spyOn(TransformResult.prototype, "offsets", "get").mockReturnValue(Uint32Array.of(0, 0, 2));
  const run = BackendService.use((backend) =>
    backend.transformBatch(encoder.encode("AC"), Uint32Array.of(0, 1, 2), TransformOp.Reverse)
  );
  const failure = await Effect.runPromise(Effect.flip(Effect.provide(run, layer)));
  expect(free).toHaveBeenCalledTimes(1);
  if (!Schema.is(BackendBoundaryError)(failure)) throw failure;
  expect(failure.reason).toBe("InvalidReply");
  expect(failure.cause).toBe(free.mock.contexts[0]);
});

test("successful WASM encoding finishes once and frees the writer", async () => {
  const finish = vi.spyOn(WasmFastqWriter.prototype, "finish");
  const free = vi.spyOn(WasmFastqWriter.prototype, "free");
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    return yield* backend.encodeFastqBatches(Stream.fromIterable(expectedRows), writeOptions);
  });

  const encoded = await Effect.runPromise(Effect.provide(program, layer));
  expect(encoded).toStrictEqual(bytes);
  expect(finish).toHaveBeenCalledTimes(1);
  expect(free).toHaveBeenCalledTimes(1);
  expect(free.mock.contexts[0]).toBe(finish.mock.contexts[0]);
});

test("caller input failure skips WASM finish and frees the writer", async () => {
  const write = vi.spyOn(WasmFastqWriter.prototype, "write_batch");
  const finish = vi.spyOn(WasmFastqWriter.prototype, "finish");
  const free = vi.spyOn(WasmFastqWriter.prototype, "free");
  const inputFailure = new Error("caller input failed");
  const input = Stream.concat(Stream.fromIterable(expectedRows), Stream.fail(inputFailure));
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    return yield* backend.encodeFastqBatches(input, writeOptions);
  });

  const failure = await Effect.runPromise(Effect.flip(Effect.provide(program, layer)));
  expect(failure).toBe(inputFailure);
  expect(write).toHaveBeenCalledTimes(2);
  expect(finish).not.toHaveBeenCalled();
  expect(free).toHaveBeenCalledTimes(1);
  expect(free.mock.contexts[0]).toBe(write.mock.contexts[0]);
});

test("interrupting a pending source disposes the writer without finishing", async () => {
  const finish = vi.spyOn(WasmFastqWriter.prototype, "finish");
  const free = vi.spyOn(WasmFastqWriter.prototype, "free");
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    const pulled = yield* Latch.make();
    const input = Stream.fromEffect(pulled.open.pipe(Effect.andThen(Effect.never)));
    const fiber = yield* Effect.forkChild(backend.encodeFastqBatches(input, writeOptions));
    yield* pulled.await;
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  });
  const exit = await Effect.runPromise(Effect.provide(program, layer));
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(finish).not.toHaveBeenCalled();
  expect(free).toHaveBeenCalledTimes(1);
});

test.each(["source", "writeBatch", "finish"])(
  "a release defect does not replace the %s failure in the full Exit",
  async (stage) => {
    const primary = new Error(stage);
    const secondary = new Error("release defect");
    const release = WasmFastqWriter.prototype.free;
    const free = vi
      .spyOn(WasmFastqWriter.prototype, "free")
      .mockImplementation(function (this: WasmFastqWriter) {
        release.call(this);
        throw secondary;
      });
    const fail = () => {
      throw primary;
    };
    const finish = vi.spyOn(WasmFastqWriter.prototype, "finish");
    if (stage === "finish") finish.mockImplementationOnce(fail);
    if (stage === "writeBatch")
      vi.spyOn(WasmFastqWriter.prototype, "write_batch").mockImplementationOnce(fail);
    const source = stage === "source" ? Stream.fail(primary) : Stream.fromIterable(expectedRows);
    const run = BackendService.use((backend) => backend.encodeFastqBatches(source, writeOptions));
    const exit = await Effect.runPromiseExit(Effect.provide(run, layer));
    expect(free).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(stage === "finish" ? 1 : 0);
    if (Exit.isSuccess(exit)) throw new Error("Expected compound failure");
    const reasons = exit.cause.reasons.map((reason) => {
      if (Cause.isFailReason(reason)) return reason.error;
      if (Cause.isDieReason(reason)) return reason.defect;
      throw new Error("Unexpected interruption");
    });
    expect(reasons).toHaveLength(2);
    expect(reasons).toContain(secondary);
    if (stage === "source") {
      expect(reasons).toContain(primary);
    } else {
      const boundary = reasons.find(Schema.is(BackendBoundaryError));
      expect(boundary?.method).toBe(stage);
      expect(boundary?.cause).toBe(primary);
    }
  }
);

test("WASM path writing fails before pulling input", async () => {
  const pull = vi.fn(() => expectedRows[0]);
  const free = vi.spyOn(WasmFastqWriter.prototype, "free");
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    const input = Stream.fromEffect(Effect.sync(pull));
    return yield* backend.writeFastqBatches(input, "reads.fastq", writeOptions);
  });

  const failure = await Effect.runPromise(Effect.flip(Effect.provide(program, layer)));
  expect(Schema.is(BackendUnavailableError)(failure)).toBe(true);
  expect(failure).toMatchObject({ method: "writeFastqBatches" });
  expect(pull).not.toHaveBeenCalled();
  expect(free).not.toHaveBeenCalled();
});
