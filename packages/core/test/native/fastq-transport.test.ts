import { readFile } from "node:fs/promises";
import { Effect, Schema, Stream } from "effect";
import { expect, test, vi } from "vitest";
import { BackendService, BackendUnavailableError } from "@genotype-ts/core/backend/common";
import {
  BackendBoundaryError,
  BackendInvalidArgumentError,
  BackendInvalidOffsetsError,
} from "../../src/internal/backend-errors";
import { backendLayer } from "@genotype-ts/core/backend/service";
import type { NativeKernel } from "@genotype-ts/core/backend/node-native";
import { makeWasmLayer } from "@genotype-ts/core/backend/wasm";
import { TransformOp } from "@genotype-ts/core/backend/kernel-types";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { requireNativeKernel, testNative } from "./harness";

const bytes = new TextEncoder().encode("@a\nA\n+\n!\n@b\nTC\n+\n##\n@c\n\n+\n\n");
const limits = { maxRecords: 2, targetBytes: 1024 };
const options = { compress: false };

const wasm = makeWasmLayer(() =>
  readFile(new URL("../../../../crates/wasm-adapter/pkg/genotype_wasm_bg.wasm", import.meta.url))
);

const implementations = [
  { name: "host", layer: backendLayer },
  { name: "WASM", layer: wasm },
];

test.each(implementations)(
  "$name stateless calls retain structured errors without operation labels",
  async ({ layer }) => {
    const program = Effect.gen(function* () {
      const backend = yield* BackendService;
      const malformed = Uint32Array.of(0, bytes.length + 1);
      const offsets = yield* Effect.flip(backend.classifyBatch(bytes, malformed));
      if (!Schema.is(BackendInvalidOffsetsError)(offsets)) throw offsets;
      expect(offsets.cause).toBeInstanceOf(Error);
      expect(offsets).not.toHaveProperty("method");
      expect(offsets.stage).toBeUndefined();

      const valid = Uint32Array.of(0, bytes.length);
      const empty = new Uint8Array();
      const invalid = yield* Effect.flip(backend.qualityBinBatch(bytes, valid, empty, empty));
      if (!Schema.is(BackendInvalidArgumentError)(invalid)) throw invalid;
      expect(invalid.cause).toBeInstanceOf(Error);
      expect(invalid.stage).toBeUndefined();

      // @ts-expect-error Invalid enum values can arrive at both JavaScript bindings.
      const mode = yield* Effect.flip(backend.checkValidBatch(bytes, valid, "not a mode"));
      expect(mode).toBeInstanceOf(BackendInvalidArgumentError);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
  }
);

test.each(implementations)(
  "$name rejects incomplete or narrowing options before FFI",
  async ({ layer }) => {
    const program = Effect.gen(function* () {
      const backend = yield* BackendService;
      const lut = new Uint8Array(4096);
      const offsets = Uint32Array.of(0, bytes.length);
      const missingReverse = {
        frameOffset: 0,
        convertStartCodons: false,
        allowAlternativeStarts: false,
        trimAtFirstStop: false,
        removeStopCodons: false,
        stopCodonChar: "*",
        unknownCodonChar: "X",
      };
      const narrowing = { ...missingReverse, reverse: false, frameOffset: 256 };
      for (const input of [missingReverse, narrowing, null]) {
        // @ts-expect-error JavaScript can omit required flags or pass null.
        const translate = backend.translateBatch(bytes, offsets, lut, lut, lut, input);
        const error = yield* Effect.flip(translate);
        if (!Schema.is(BackendInvalidArgumentError)(error)) throw error;
        expect(Schema.isSchemaError(error.cause)).toBe(true);
      }
      const merge = backend.mergePairedReadsBatch(
        bytes,
        offsets,
        bytes,
        offsets,
        bytes,
        offsets,
        bytes,
        offsets,
        bytes,
        offsets,
        // @ts-expect-error A null options argument must not reach the host.
        null
      );
      const error = yield* Effect.flip(merge);
      if (!Schema.is(BackendInvalidArgumentError)(error)) throw error;
      expect(Schema.isSchemaError(error.cause)).toBe(true);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
  }
);

test("a throwing configuration getter cannot turn an invalid argument into a defect", async () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const unreadable = {
    get compress(): boolean {
      throw revoked.proxy;
    },
  };
  const program = BackendService.use((backend) =>
    backend.encodeFastqBatches(Stream.die("must not pull"), unreadable)
  );
  const error = await Effect.runPromise(program.pipe(Effect.flip, Effect.provide(backendLayer)));
  if (!Schema.is(BackendInvalidArgumentError)(error)) throw error;
  expect(error.stage).toBe("open");
  expect(error.cause === revoked.proxy).toBe(true);
});

testNative("incomplete native owners are disposed before reading or pulling input", async () => {
  const addon: NativeKernel & { FastqReader?: unknown; FastqWriter?: unknown } =
    requireNativeKernel();
  const { FastqReader, FastqWriter } = addon;
  const reader = { dispose: vi.fn() };
  const writer = { dispose: vi.fn(), writeBatch: vi.fn() };
  addon.FastqReader = { openBytes: () => reader };
  addon.FastqWriter = { openBytes: () => writer };

  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    const read = backend.readFastqBatchesFromBytes(bytes, limits);
    const rejected = yield* Effect.flip(Stream.runDrain(read));
    expect(rejected).toMatchObject({ stage: "open", reason: "InvalidReply", cause: reader });
    expect(reader.dispose).toHaveBeenCalledOnce();

    const write = backend.encodeFastqBatches(Stream.die("must not pull"), options);
    const failed = yield* Effect.flip(write);
    expect(failed).toMatchObject({ stage: "open", reason: "InvalidReply", cause: writer });
    expect(writer.dispose).toHaveBeenCalledOnce();
  });
  try {
    await Effect.runPromise(program.pipe(Effect.provide(backendLayer)));
  } finally {
    addon.FastqReader = FastqReader;
    addon.FastqWriter = FastqWriter;
  }
});

testNative("native transform replies cannot silently narrow invalid offsets", async () => {
  const raw = { data: Buffer.from("A"), offsets: [0, 1 + 2 ** 32] };
  const spy = vi.spyOn(requireNativeKernel(), "transformBatch").mockReturnValueOnce(raw);
  try {
    const program = BackendService.use((backend) =>
      backend.transformBatch(raw.data, Uint32Array.of(0, 1), TransformOp.Reverse)
    );
    const failure = await Effect.runPromise(Effect.flip(Effect.provide(program, backendLayer)));
    if (!Schema.is(BackendBoundaryError)(failure)) throw failure;
    expect(failure.reason).toBe("InvalidReply");
    expect(failure.cause).toBe(raw);
  } finally {
    spy.mockRestore();
  }
});

test("owned readers restart, obey both limits, and retain extracted columns past EOF", async () => {
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    const source = backend.readFastqBatchesFromBytes(bytes, limits);
    const first = yield* source.pipe(Stream.take(1), Stream.runCollect);
    const again = yield* Stream.runCollect(source);
    expect(again.map((b) => b.count)).toEqual([2, 1]);
    expect(first[0]).toEqual(again[0]);
    expect(first[0]?.sequenceData).not.toBe(again[0]?.sequenceData);
    expect([...first[0]!.sequenceData]).toEqual([65, 84, 67]);
    const tiny = backend.readFastqBatchesFromBytes(bytes, { maxRecords: 3, targetBytes: 1 });
    const singles = yield* Stream.runCollect(tiny);
    expect(singles.map((b) => b.count)).toEqual([1, 1, 1]);
    const encoded = yield* backend.encodeFastqBatches(Stream.fromIterable(singles), options);
    expect([...encoded]).toEqual([...bytes]);
  });
  await Effect.runPromise(program.pipe(Effect.provide(backendLayer)));
});

test("invalid configuration stays typed and does not pull the caller", async () => {
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    for (const maxRecords of [0, -1, 0.5, Infinity, 0xffff_ffff]) {
      const source = backend.readFastqBatchesFromBytes(bytes, { ...limits, maxRecords });
      const failed = yield* Effect.flip(Stream.runDrain(source));
      expect(failed).toBeInstanceOf(BackendInvalidArgumentError);
      if (Schema.is(BackendInvalidArgumentError)(failed))
        expect(Schema.isSchemaError(failed.cause)).toBe(true);
    }
    const source = Stream.die("must not pull before opening");
    const invalidOptions = { compress: "no" };
    // @ts-expect-error JavaScript callers can pass malformed options.
    const failed = yield* Effect.flip(backend.encodeFastqBatches(source, invalidOptions));
    expect(failed).toBeInstanceOf(BackendInvalidArgumentError);
  });
  await Effect.runPromise(program.pipe(Effect.provide(backendLayer)));
});

test("the null layer rejects file writes before input consumption", async () => {
  const fail = BackendService.use((backend) =>
    backend.writeFastqBatches(Stream.die("input pulled"), "unavailable", options)
  );
  const error = await Effect.runPromise(
    fail.pipe(Effect.provide(BackendService.NullLayer), Effect.flip)
  );
  expect(error).toBeInstanceOf(BackendUnavailableError);
});

test("caller offsets and source failures are distinct from binding failures", async () => {
  const program = Effect.gen(function* () {
    const backend = yield* BackendService;
    const input = yield* Stream.runCollect(backend.readFastqBatchesFromBytes(bytes, limits));
    const bad: FastqBatch = { ...input[0]!, qualityOffsets: new Uint32Array([0, 2, 1]) };
    const write = backend.encodeFastqBatches(Stream.make(bad), options);
    expect(yield* Effect.flip(write)).toBeInstanceOf(BackendInvalidOffsetsError);
    const transform = backend.transformBatch(bytes, new Uint32Array([0, 1]), TransformOp.UpperCase);
    expect(yield* Effect.flip(transform)).toBeInstanceOf(BackendInvalidOffsetsError);
    const unusable = new Proxy(Uint32Array.of(0, bytes.length), {});
    const proxied = backend.transformBatch(bytes, unusable, TransformOp.UpperCase);
    expect(yield* Effect.flip(proxied)).toBeInstanceOf(BackendInvalidOffsetsError);
    const original = new Error("producer");
    const source = Stream.make(input[0]!).pipe(Stream.concat(Stream.fail(original)));
    const failure = yield* Effect.flip(backend.encodeFastqBatches(source, options));
    expect(failure).toBe(original);
  });
  await Effect.runPromise(program.pipe(Effect.provide(backendLayer)));
});
