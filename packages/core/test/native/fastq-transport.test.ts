import { Effect, Schema, Stream } from "effect";
import { expect, test, vi } from "vitest";
import { BackendService, BackendUnavailableError } from "@genotype-ts/core/backend/common";
import {
  BackendBoundaryError,
  BackendInvalidArgumentError,
  BackendInvalidOffsetsError,
} from "../../src/internal/backend-errors";
import { backendLayer } from "@genotype-ts/core/backend/service";
import { TransformOp } from "@genotype-ts/core/backend/kernel-types";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { requireNativeKernel, testNative } from "./harness";

const bytes = new TextEncoder().encode("@a\nA\n+\n!\n@b\nTC\n+\n##\n@c\n\n+\n\n");
const limits = { maxRecords: 2, targetBytes: 1024 };
const options = { compress: false };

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
