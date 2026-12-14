import {
  Cause,
  Context,
  Effect,
  Latch,
  Layer,
  ManagedRuntime,
  Result,
  Schema,
  Stream,
} from "effect";
import { beforeEach, expect, expectTypeOf, test, vi } from "vitest";
import {
  BackendService,
  BackendUnavailableError,
  BatchLimits,
} from "@genotype-ts/core/backend/common";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { backendRuntime } from "@genotype-ts/core/backend/service";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { packFastqBatches } from "@genotype-ts/core/formats/fastq/batch";
import { FastqWriter } from "@genotype-ts/core/formats/fastq/writer";
import type { FastqSequence } from "@genotype-ts/core/types";
import { packFastqBatchStream } from "../../../src/internal/fastq-packing";
import { genotypeStringInternal } from "../../../src/internal/genotype-string";

const state = vi.hoisted<{
  batches: FastqBatch[];
  events: string[];
  writeFailure?: BackendUnavailableError;
  unavailable?: BackendUnavailableError;
}>(() => ({ batches: [], events: [] }));

function writeBatches<E, R>(batches: Stream.Stream<FastqBatch, E, R>, output: string) {
  const write = Stream.runForEach(batches, (batch) => {
    if (state.writeFailure) return Effect.fail(state.writeFailure);
    return Effect.sync(() => {
      state.batches.push(batch);
    });
  });
  return Effect.acquireUseRelease(
    Effect.sync(() => state.events.push(`open:${output}`)),
    () => write.pipe(Effect.andThen(Effect.sync(() => state.events.push("finish")))),
    () => Effect.sync(() => state.events.push("dispose"))
  );
}

vi.mock("@genotype-ts/core/backend/service", () => {
  const layer = Layer.effect(
    BackendService,
    Effect.map(BackendService, (service) =>
      BackendService.of({
        ...service,
        writeFastqBatches: (batches, path) => {
          if (state.unavailable) return Effect.fail(state.unavailable);
          return writeBatches(batches, path).pipe(Effect.asVoid);
        },
        encodeFastqBatches: (batches, options) =>
          writeBatches(batches, `bytes:${options.compress}`).pipe(Effect.as(new Uint8Array([42]))),
      })
    )
  ).pipe(Layer.provide(BackendService.NullLayer));
  return { backendRuntime: ManagedRuntime.make(layer) };
});

beforeEach(() => {
  state.batches = [];
  state.events = [];
  delete state.writeFailure;
  delete state.unavailable;
});

async function collectBatches(
  batches: AsyncIterable<Result.Result<FastqBatch, Schema.SchemaError>>
): Promise<FastqBatch[]> {
  const collected: FastqBatch[] = [];
  for await (const batch of batches) collected.push(Result.getOrThrow(batch));
  return collected;
}

function row(id: string, description?: string): FastqSequence {
  return createFastqRecord({
    id,
    description,
    sequence: "A",
    quality: "!",
    qualityEncoding: "phred33",
  });
}

test("sort packing snapshots an omitted-ID record before pulling its successor", async () => {
  const record = createFastqRecord({
    id: "original",
    sequence: "A",
    quality: "!",
    qualityEncoding: "phred33",
  });
  async function* source() {
    yield { ...record, id: "" };
    genotypeStringInternal.mutableBytes(record.sequence)[0] = 67;
    yield record;
  }

  const batches = await collectBatches(packFastqBatches(source(), 128, 2));

  expect(batches.map((batch) => [...batch.sequenceData])).toEqual([[65, 67]]);
  expect(batches.map((batch) => [...batch.nameOffsets])).toEqual([[0, 0, 8]]);
});

test("packing snapshots reused fields directly into independent batch columns", async () => {
  const record = row("a");
  const copySequence = vi.spyOn(record.sequence, "toBytes");
  const copyQuality = vi.spyOn(record.quality, "toBytes");
  async function* source() {
    yield record;
    genotypeStringInternal.mutableBytes(record.sequence)[0] = 67;
    genotypeStringInternal.mutableBytes(record.quality)[0] = 35;
    yield record;
    yield row("last");
  }

  const [first, second] = await collectBatches(packFastqBatches(source(), 1024, 2));
  expect(first?.sequenceData).toEqual(Uint8Array.of(65, 67));
  expect(first?.qualityData).toEqual(Uint8Array.of(33, 35));
  expect(second?.qualityData).toEqual(Uint8Array.of(33));
  expect(first?.sequenceData.buffer).not.toBe(second?.sequenceData.buffer);
  expect(first?.qualityData.buffer).not.toBe(second?.qualityData.buffer);
  expect(first?.descriptionData.buffer).not.toBe(second?.descriptionData.buffer);
  expect(copySequence).not.toHaveBeenCalled();
  expect(copyQuality).not.toHaveBeenCalled();
});

test("both packing drivers count UTF-8 and all four terminal offsets, with oversized records alone", async () => {
  const records = [row("é", "猫"), row("b"), row("😀".repeat(12)), row("last")];
  async function* source() {
    yield* records;
  }
  // 16 terminal bytes + first row (16 + 2 + 3 + 1 + 1) + second row (16 + 1 + 1 + 1).
  const limits = BatchLimits.make({ maxRecords: 10, targetBytes: 58 });
  const sorter = await collectBatches(packFastqBatches(source(), 58, 10));
  const typed = await Effect.runPromise(
    packFastqBatchStream(Stream.fromIterable(records), limits).pipe(Stream.runCollect)
  );

  expect(typed).toEqual(sorter);
  expect(typed.map((batch) => batch.count)).toEqual([2, 1, 1]);
  expect(typed.map((batch) => [...batch.nameOffsets])).toEqual([
    [0, 2, 3],
    [0, 48],
    [0, 4],
  ]);
  expect(typed.map((batch) => [...batch.descriptionOffsets])).toEqual([
    [0, 3, 3],
    [0, 0],
    [0, 0],
  ]);
  expect(typed.map((batch) => [...batch.sequenceOffsets])).toEqual([
    [0, 1, 2],
    [0, 1],
    [0, 1],
  ]);
  expect(typed.map((batch) => [...batch.qualityOffsets])).toEqual([
    [0, 1, 2],
    [0, 1],
    [0, 1],
  ]);
});

test("packing carries one pending row across the byte boundary without pulling another", async () => {
  let pulled = 0;
  async function* records() {
    for (const record of [row("é", "猫"), row("b"), row("c")]) {
      pulled++;
      yield record;
    }
  }

  const batches = packFastqBatches(records(), 55, 10);
  const first = await batches.next();
  expect(first).toMatchObject({
    done: false,
    value: { success: { count: 1, nameData: new Uint8Array([195, 169]) } },
  });
  expect(pulled).toBe(2);
  const second = await batches.next();
  expect(second).toMatchObject({
    done: false,
    value: { success: { count: 2, nameData: new Uint8Array([98, 99]) } },
  });
  await expect(batches.next()).resolves.toMatchObject({ done: true });
});

test("each typed consumption packs only the demanded prefix of a source chunk", async () => {
  const records = Stream.make(row("valid"), { ...row("invalid"), length: 2 });
  const limits = BatchLimits.make({ maxRecords: 1, targetBytes: 1024 });
  const firstBatch = packFastqBatchStream(records, limits).pipe(Stream.take(1), Stream.runCollect);

  const first = await Effect.runPromise(firstBatch);
  const second = await Effect.runPromise(firstBatch);
  expect(first.map((batch) => batch.count)).toEqual([1]);
  expect(second).toEqual(first);
  const full = packFastqBatchStream(records, limits).pipe(Stream.runDrain, Effect.flip);
  expect(Schema.isSchemaError(await Effect.runPromise(full))).toBe(true);
});

test("writer packing preserves omitted names without repeating input admission", async () => {
  const output = { ...row("original"), id: "" };
  const scan = vi.spyOn(output.quality, "charCodeAt");
  const packed = packFastqBatchStream(Stream.make(output), { maxRecords: 1, targetBytes: 128 });
  const [batch] = await Effect.runPromise(Stream.runCollect(packed));
  expect(batch?.nameOffsets).toEqual(Uint32Array.of(0, 0));
  expect(batch?.qualityData).toEqual(Uint8Array.of(33));
  expect(scan).not.toHaveBeenCalled();
});

test("incomplete writer input fails in the expected channel", async () => {
  const { quality, ...missing } = row("bad");
  // @ts-expect-error A JavaScript producer omitted the quality column.
  const packed = packFastqBatchStream(Stream.make(missing), { maxRecords: 1, targetBytes: 128 });
  const failed = await Effect.runPromise(Effect.flip(Stream.runDrain(packed)));
  expect(Schema.isSchemaError(failed)).toBe(true);
});

test("typed packing preserves service requirements and the original source error without a final flush", async () => {
  class Input extends Context.Service<Input, FastqSequence>()("fastq-packing-test/Input") {}
  const failure = { source: "upstream" };
  const source = Stream.fromEffect(Input).pipe(Stream.concat(Stream.fail(failure)));
  const limits = BatchLimits.make({ maxRecords: 10, targetBytes: 1024 });
  const observed: FastqBatch[] = [];
  const packed = packFastqBatchStream(source, limits);
  expectTypeOf(packed).toEqualTypeOf<
    Stream.Stream<FastqBatch, { source: string } | Schema.SchemaError, Input>
  >();
  const result = await Effect.runPromise(
    packed.pipe(
      Stream.runForEach((batch) => Effect.sync(() => observed.push(batch))),
      Effect.provideService(Input, row("pending")),
      Effect.result
    )
  );

  expect(result).toEqual(Result.fail(failure));
  expect(observed).toEqual([]);
});

test("writer encodes multiple records as one batch and returns the backend bytes", async () => {
  const record = row("reused");
  async function* source() {
    yield record;
    genotypeStringInternal.mutableBytes(record.sequence)[0] = 67;
    genotypeStringInternal.mutableBytes(record.quality)[0] = 35;
    yield record;
  }
  const bytes = await new FastqWriter({ compress: true }).toBytes(source());

  expect(bytes).toEqual(new Uint8Array([42]));
  expect(state.batches.map((batch) => batch.count)).toEqual([2]);
  expect(state.batches[0]?.sequenceData).toEqual(Uint8Array.of(65, 67));
  expect(state.batches[0]?.qualityData).toEqual(Uint8Array.of(33, 35));
  expect(state.events).toEqual(["open:bytes:true", "finish", "dispose"]);
});

test("a producer rejecting with Effect's completion sentinel is not successful EOF", async () => {
  const failure = Cause.Done();
  async function* input() {
    yield row("pending");
    throw failure;
  }
  await expect(new FastqWriter().toBytes(input())).rejects.toBe(failure);
  expect(state.events).toEqual(["open:bytes:false", "dispose"]);
  expect(state.batches).toEqual([]);
});

test("writer retains a producer error and awaits iterator return without flushing partial input", async () => {
  const failure = new Error("producer failure");
  const closing = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  let pulls = 0;
  const source: AsyncIterable<FastqSequence> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<FastqSequence>> {
          if (++pulls === 1) return { done: false, value: row("pending") };
          throw failure;
        },
        async return(): Promise<IteratorResult<FastqSequence>> {
          closing.openUnsafe();
          await Effect.runPromise(release.await);
          return { done: true, value: undefined };
        },
      };
    },
  };

  let settled = false;
  const pending = new FastqWriter().writeFile("reads.fastq", source).finally(() => {
    settled = true;
  });
  await Effect.runPromise(closing.await);
  try {
    expect(settled).toBe(false);
    expect(state.batches).toEqual([]);
  } finally {
    release.openUnsafe();
  }
  await expect(pending).rejects.toBe(failure);
  expect(state.events).toEqual(["open:reads.fastq", "dispose"]);
});

test("early completion preserves an iterator's own UnknownError from return", async () => {
  const backend = await backendRuntime.runPromise(BackendService);
  const selected = vi
    .spyOn(backend, "encodeFastqBatches")
    .mockImplementation((batches) =>
      writeBatches(Stream.take(batches, 1), "selected").pipe(Effect.as(new Uint8Array()))
    );
  const failure = new Cause.UnknownError(new Error("iterator close"));
  const record = row("read");
  const source: AsyncIterable<FastqSequence> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: false, value: record }),
      return: () => Promise.reject(failure),
    }),
  };
  try {
    await expect(new FastqWriter().toBytes(source)).rejects.toBe(failure);
    expect(state.events).toEqual(["open:selected", "dispose"]);
  } finally {
    selected.mockRestore();
  }
});

test("a producer error takes precedence over a failure closing its iterator", async () => {
  const failure = new Error("producer failure");
  const close = vi.fn().mockRejectedValue(new Error("cleanup failure"));
  const source: AsyncIterable<FastqSequence> = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(failure),
      return: close,
    }),
  };

  await expect(new FastqWriter().toBytes(source)).rejects.toBe(failure);
  expect(close).toHaveBeenCalledOnce();
  expect(state.events).toEqual(["open:bytes:false", "dispose"]);
});

test("combining pull and close failures does not inspect the producer's rejected values", async () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const ordinary = new Error("ordinary rejection");
  for (const [pull, close] of [
    [proxy, ordinary],
    [ordinary, proxy],
  ] as const) {
    const source: AsyncIterable<FastqSequence> = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(pull),
        return: () => Promise.reject(close),
      }),
    };
    const same = await new FastqWriter().toBytes(source).then(
      () => false,
      (error) => error === pull
    );
    expect(same).toBe(true);
  }
});

test("writer stops at the first full batch on write failure and waits for producer cleanup", async () => {
  const failure = new BackendUnavailableError({
    message: "write failed",
  });
  state.writeFailure = failure;
  const closing = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  let pulls = 0;
  async function* source() {
    const record = row("read");
    try {
      for (;;) {
        pulls++;
        yield record;
      }
    } finally {
      closing.openUnsafe();
      await Effect.runPromise(release.await);
    }
  }

  let settled = false;
  const pending = new FastqWriter().writeFile("reads.fastq", source()).finally(() => {
    settled = true;
  });
  await Effect.runPromise(closing.await);
  try {
    expect(pulls).toBe(4096);
    expect(settled).toBe(false);
  } finally {
    release.openUnsafe();
  }
  await expect(pending).rejects.toBe(failure);
  expect(state.events).toEqual(["open:reads.fastq", "dispose"]);
});

test("unsupported file writing does not acquire the input iterator", async () => {
  const failure = new BackendUnavailableError({
    message: "no file support",
  });
  state.unavailable = failure;
  const getIterator = vi.fn(async function* () {
    yield row("read");
  });

  await expect(
    new FastqWriter().writeFile("reads.fastq", { [Symbol.asyncIterator]: getIterator })
  ).rejects.toBe(failure);
  expect(getIterator).not.toHaveBeenCalled();
});

test("a malformed row fails packing without writing or finishing a partial batch", async () => {
  async function* source() {
    yield row("good");
    yield { ...row("bad"), description: "line\nbreak" };
  }

  await expect(new FastqWriter().toBytes(source())).rejects.toBeInstanceOf(Schema.SchemaError);
  expect(state.batches).toEqual([]);
  expect(state.events).toEqual(["open:bytes:false", "dispose"]);
});
