import { NodeFileSystem } from "@effect/platform-node";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Latch,
  Option,
  PlatformError,
  Stream,
} from "effect";
import { join } from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { expect, test } from "vitest";
import { CompressionService } from "../../src/compression/service";
import { CompressionError } from "../../src/errors";
import { readBytes } from "../../src/internal/io/bytes";
import { fileContents, ReadMode } from "../../src/internal/io/files";
import { writeChunks, writeText } from "../../src/io/file-writer";

const path = "bytes.bin";

// Keep Effect's stock file-to-stream implementation; substitute only opening and the handle.
function withOpen(open: FileSystem.FileSystem["open"]): FileSystem.FileSystem {
  return FileSystem.make({ ...FileSystem.makeNoop({}), open });
}

function withFile(
  operations: Partial<Pick<FileSystem.File, "readAlloc" | "writeAll">>,
  close: Effect.Effect<void>
): FileSystem.FileSystem {
  const unused = Effect.die(new Error("Unexpected filesystem operation"));
  const file: FileSystem.File = {
    [FileSystem.FileTypeId]: FileSystem.FileTypeId,
    stat: unused,
    seek: () => unused,
    sync: unused,
    read: () => unused,
    readAlloc: () => unused,
    truncate: () => unused,
    write: () => unused,
    writeAll: () => unused,
    ...operations,
  };
  return withOpen(() => Effect.acquireRelease(Effect.succeed(file), () => close));
}

function typedFailure<A, E>(exit: Exit.Exit<A, E>, expected: NoInfer<E>) {
  if (Exit.isSuccess(exit)) throw new Error("Expected a failed exit");
  expect(exit.cause.reasons).toHaveLength(1);
  const [reason] = exit.cause.reasons;
  if (!reason || !Cause.isFailReason(reason)) throw new Error(Cause.pretty(exit.cause));
  expect(reason.error).toBe(expected);
}

function ioFailure(method: string) {
  return PlatformError.badArgument({ module: "FileSystem", method });
}

function trackReads(fs: FileSystem.FileSystem, bothOpened: Deferred.Deferred<void>) {
  const handles: Array<{ reads: number; closes: number }> = [];
  const wrapped = FileSystem.make({
    ...fs,
    open: (name, options) =>
      Effect.gen(function* () {
        const handle = { reads: 0, closes: 0 };
        // Register first so the stock close runs before this observer.
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            handle.closes++;
          })
        );
        const file = yield* fs.open(name, options);
        handles.push(handle);
        if (handles.length === 3) yield* Deferred.succeed(bothOpened, undefined);
        return {
          ...file,
          readAlloc: (size: number) =>
            Effect.gen(function* () {
              handle.reads++;
              // The concurrent takes must both open before either can read.
              if (handle !== handles[0]) yield* Deferred.await(bothOpened);
              return yield* file.readAlloc(size);
            }),
        };
      }),
  });
  return { wrapped, handles };
}

test("take(0) returns no bytes without opening the file", async () => {
  let opens = 0;
  const fs = withOpen(() =>
    Effect.sync(() => {
      opens++;
      throw new Error("take(0) must not open the file");
    })
  );

  const data = await Effect.runPromise(
    readBytes(path).pipe(
      Stream.take(0),
      Stream.runCollect,
      Effect.provideService(FileSystem.FileSystem, fs)
    )
  );
  expect(data).toEqual([]);
  expect(opens).toBe(0);
});

test("exact takes of one stream can run repeatedly and concurrently with independent handles", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const input = join(dir, path);
      const bytes = new Uint8Array(64 * 1024 + 1).fill(0x41);
      bytes[bytes.length - 1] = 0x42;
      yield* fs.writeFile(input, bytes);

      const bothOpened = yield* Deferred.make<void>();
      const { wrapped, handles } = trackReads(fs, bothOpened);
      // Fail the barrier rather than leaving an uninterruptible pull hung.
      yield* Effect.forkChild(
        Deferred.die(
          bothOpened,
          new Error("Concurrent takes did not open independent handles")
        ).pipe(Effect.delay("1 second"))
      );

      const source = readBytes(input);
      const exact = source.pipe(Stream.take(2), Stream.runCollect);
      const first = yield* exact.pipe(Effect.provideService(FileSystem.FileSystem, wrapped));
      expect(first.map((chunk) => Uint8Array.from(chunk))).toEqual([
        bytes.subarray(0, -1),
        Uint8Array.of(0x42),
      ]);
      const concurrent = yield* Effect.all([exact, exact], { concurrency: 2 }).pipe(
        Effect.provideService(FileSystem.FileSystem, wrapped)
      );
      expect(concurrent).toEqual([first, first]);
      const throughEof = yield* Stream.runCollect(source).pipe(
        Effect.provideService(FileSystem.FileSystem, wrapped)
      );
      expect(throughEof).toEqual(first);
      expect(handles).toEqual([
        { reads: 2, closes: 1 },
        { reads: 2, closes: 1 },
        { reads: 2, closes: 1 },
        { reads: 3, closes: 1 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer), Effect.timeout("2 seconds"))
  );
});

test.each(["read", "write"])(
  "interrupt during %s waits for I/O and then for close",
  async (operation) => {
    const events: string[] = [];
    const bytes = Uint8Array.of(0x41);
    const ioStarted = Deferred.makeUnsafe<void>();
    const ioMayFinish = Deferred.makeUnsafe<void>();
    const closeStarted = Deferred.makeUnsafe<void>();
    const closeMayFinish = Deferred.makeUnsafe<void>();
    const io = Effect.gen(function* () {
      events.push(operation);
      yield* Deferred.succeed(ioStarted, undefined);
      yield* Deferred.await(ioMayFinish);
      events.push("I/O finished");
    });
    const close = Effect.gen(function* () {
      events.push("close");
      yield* Deferred.succeed(closeStarted, undefined);
      yield* Deferred.await(closeMayFinish);
      events.push("close finished");
    });
    const fs = withFile(
      { readAlloc: () => Effect.as(io, Option.some(bytes)), writeAll: () => io },
      close
    );
    const source = Stream.fromEffectRepeat(
      Effect.sync(() => {
        events.push("pull");
        return bytes;
      })
    ).pipe(Stream.take(2));
    const work =
      operation === "read"
        ? Stream.runForEach(readBytes(path), () =>
            Effect.sync(() => {
              events.push("emit");
            })
          )
        : writeChunks(path, source);
    const pending = operation === "read" ? ["read"] : ["pull", "write"];

    await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* Effect.forkChild(work);
        yield* Deferred.await(ioStarted).pipe(Effect.timeout("1 second"));
        // Send the interrupt now, while the I/O gate is still closed.
        worker.interruptUnsafe();
        yield* Effect.yieldNow;
        expect(events).toEqual(pending);
        expect(worker.pollUnsafe()).toBeUndefined();

        yield* Deferred.succeed(ioMayFinish, undefined);
        yield* Deferred.await(closeStarted).pipe(Effect.timeout("1 second"));
        yield* Effect.yieldNow;
        expect(events).toEqual([...pending, "I/O finished", "close"]);
        expect(worker.pollUnsafe()).toBeUndefined();

        yield* Deferred.succeed(closeMayFinish, undefined);
        const exit = yield* Fiber.await(worker).pipe(Effect.timeout("1 second"));
        if (Exit.isSuccess(exit)) throw new Error("Expected interruption");
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(events).toEqual([...pending, "I/O finished", "close", "close finished"]);
      }).pipe(
        Effect.ensuring(
          Effect.andThen(
            Deferred.succeed(ioMayFinish, undefined),
            Deferred.succeed(closeMayFinish, undefined)
          )
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provide(CompressionService.Live)
      )
    );
  }
);

test("the next formatted batch waits for successful write acknowledgment", async () => {
  const started = Latch.makeUnsafe();
  const acknowledge = Latch.makeUnsafe();
  const events: string[] = [];
  async function* rows() {
    try {
      events.push("first");
      yield "a".repeat(65_536);
      events.push("second");
      yield "b";
    } finally {
      events.push("return");
    }
  }
  const writeAll = Effect.fnUntraced(function* (bytes: Uint8Array) {
    events.push(`write ${bytes.length}`);
    yield* started.open;
    yield* acknowledge.await;
    events.push("ack");
  });
  const fs = withFile(
    { writeAll },
    Effect.sync(() => {
      events.push("closed");
    })
  );
  const result = Effect.runPromise(
    writeText(path, rows()).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provide(CompressionService.Live)
    )
  );
  try {
    await Effect.runPromise(started.await.pipe(Effect.timeout("2 seconds")));
    expect(events).toEqual(["first", "write 65536"]);
  } finally {
    acknowledge.openUnsafe();
    await result;
  }
  expect(events).toEqual([
    "first",
    "write 65536",
    "ack",
    "second",
    "return",
    "write 1",
    "ack",
    "closed",
  ]);
});

test("acquisition errors stay typed and do not pull a text source", async () => {
  const error = ioFailure("open");
  let pulls = 0;
  async function* source() {
    pulls++;
    yield "not written";
  }
  const fs = withOpen(() => Effect.fail(error));
  const read = Stream.runDrain(readBytes(path)).pipe(
    Effect.provideService(FileSystem.FileSystem, fs)
  );
  const write = writeText(path, source()).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provide(CompressionService.Live)
  );

  typedFailure(await Effect.runPromiseExit(read), error);
  typedFailure(await Effect.runPromiseExit(write), error);
  expect(pulls).toBe(0);
});

test.each(["read", "write"])(
  "%s errors stay typed and close the opened handle once",
  async (operation) => {
    const error = ioFailure(operation);
    let closes = 0;
    let pulls = 0;
    const fs = withFile(
      { readAlloc: () => Effect.fail(error), writeAll: () => Effect.fail(error) },
      Effect.sync(() => {
        closes++;
      })
    );
    const source = Stream.fromEffectRepeat(
      Effect.sync(() => {
        pulls++;
        return Uint8Array.of(0x41);
      })
    ).pipe(Stream.take(2));
    const work =
      operation === "read" ? Stream.runDrain(readBytes(path)) : writeChunks(path, source);
    const exit = await Effect.runPromiseExit(
      work.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provide(CompressionService.Live)
      )
    );

    typedFailure(exit, error);
    expect(closes).toBe(1);
    expect(pulls).toBe(operation === "read" ? 0 : 1);
  }
);

const SourceChunk = Context.Service<Uint8Array>("scoped-bytes/SourceChunk");

test("writeChunks preserves caller dependencies and typed failures, leaving written bytes in place", async () => {
  const error = new Error("next chunk unavailable");
  const source = Stream.concat(Stream.fromEffect(SourceChunk), Stream.fail(error));

  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const output = join(dir, path);
      yield* fs.writeFileString(output, "previous contents");

      const exit = yield* writeChunks(output, source).pipe(
        Effect.provideService(SourceChunk, Uint8Array.of(0, 255)),
        Effect.exit
      );
      typedFailure(exit, error);
      expect(Array.from(yield* fs.readFile(output))).toEqual([0, 255]);
    }).pipe(Effect.scoped, Effect.provide([NodeFileSystem.layer, CompressionService.Live]))
  );
});

test("writeChunks keeps both the producer failure and close defect in the stock exit", async () => {
  const producerError = new Error("source failed");
  const closeError = new Error("close failed");
  let closes = 0;
  const fs = withFile(
    {},
    Effect.sync(() => {
      closes++;
    }).pipe(Effect.andThen(Effect.die(closeError)))
  );
  const exit = await Effect.runPromiseExit(
    writeChunks(path, Stream.fail(producerError)).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provide(CompressionService.Live)
    )
  );

  if (Exit.isSuccess(exit)) throw new Error("Expected both failures");
  // Effect promotes the source failure to a defect when scoped release also dies.
  const defects = exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect);
  expect(defects).toHaveLength(2);
  expect(defects).toContain(producerError);
  expect(defects).toContain(closeError);
  expect(exit.cause.reasons).toHaveLength(2);
  expect(closes).toBe(1);
});

for (const format of ["gzip", "zstd"] as const) {
  test.each(["eof", "cancel", "corrupt", "read failure"])(
    `${format} Web reader awaits exactly one file close on %s`,
    async (end) => {
      const payload = Buffer.from("text\n".repeat(20_000));
      const encode = format === "gzip" ? gzipSync : zstdCompressSync;
      const input = end === "corrupt" ? Buffer.from("invalid".repeat(20)) : encode(payload);
      const failure = ioFailure("read");
      const reading = Latch.makeUnsafe();
      const resume = Latch.makeUnsafe(end !== "cancel");
      const closing = Latch.makeUnsafe();
      const release = Latch.makeUnsafe();
      const events: string[] = [];
      let reads = 0;
      const read = Effect.gen(function* () {
        if (reads++ === 0) {
          yield* reading.open;
          yield* resume.await;
          return Option.some(input);
        }
        if (end === "read failure") return yield* Effect.fail(failure);
        return Option.none<Uint8Array>();
      });
      const close = Effect.gen(function* () {
        events.push("closing");
        yield* closing.open;
        yield* release.await;
        events.push("closed");
      });
      const fs = withFile({ readAlloc: () => read }, close);
      const mode = ReadMode.cases.Decompress.make({ format, options: {} });
      const web = await Effect.runPromise(
        fileContents(path, mode).pipe(
          Effect.flatMap((bytes) => Stream.toReadableStreamEffect(bytes)),
          Effect.provideService(FileSystem.FileSystem, fs)
        )
      );

      async function cancelPending() {
        await Effect.runPromise(reading.await);
        const cancel = web.cancel();
        resume.openUnsafe();
        await cancel;
      }

      const consume = end === "cancel" ? cancelPending() : new Response(web).arrayBuffer();
      const result = consume.finally(() => events.push("exit"));
      try {
        await Effect.runPromise(closing.await.pipe(Effect.timeout("2 seconds")));
        expect(events).toEqual(["closing"]);
      } finally {
        resume.openUnsafe();
        release.openUnsafe();
      }
      switch (end) {
        case "eof":
          await expect(result).resolves.toEqual(Uint8Array.from(payload).buffer);
          break;
        case "cancel":
          await expect(result).resolves.toBeUndefined();
          break;
        case "corrupt":
          await expect(result).rejects.toBeInstanceOf(CompressionError);
          break;
        case "read failure":
          await expect(result).rejects.toBe(failure);
      }
      expect(events).toEqual(["closing", "closed", "exit"]);
    }
  );
}
