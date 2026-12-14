import { NodeFileSystem } from "@effect/platform-node";
import { Cause, Effect, Exit, Fiber, FileSystem, Latch, Stream } from "effect";
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readBytes, writeBytes } from "../../src/internal/io/bytes";

function fillPipe(peer: number) {
  const block = Buffer.alloc(4096);
  expect(() => {
    // Stop at EAGAIN, not at an assumed platform-specific capacity.
    for (let size = 0; size < 16 * 1024 * 1024; ) {
      size += writeSync(peer, block);
    }
  }).toThrow(expect.objectContaining({ code: "EAGAIN" }));
  expect(() => writeSync(peer, Buffer.of(1))).toThrow(expect.objectContaining({ code: "EAGAIN" }));
}

const openPipe = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const path = join(dir, "pipe");
  execFileSync("mkfifo", [path]);
  const openPeer = Effect.sync(() => openSync(path, constants.O_RDWR | constants.O_NONBLOCK));
  const closePeer = (peer: number) => Effect.sync(() => closeSync(peer));
  const peer = yield* Effect.acquireRelease(openPeer, closePeer);
  return { path, peer };
});

// Use the real platform file and release. Only observe entry, completion and
// the last instant before the platform's own close finalizer starts.
function observe(fs: FileSystem.FileSystem, started: Latch.Latch, events: string[]) {
  const transfer = <A, E>(io: Effect.Effect<A, E>) =>
    started.open.pipe(
      Effect.andThen(io),
      Effect.tap(() => Effect.sync(() => events.push("transferred")))
    );

  return FileSystem.make({
    ...fs,
    open: (path, options) =>
      Effect.gen(function* () {
        const file = yield* fs.open(path, options);
        yield* Effect.addFinalizer(() => Effect.sync(() => events.push("closing")));
        return {
          ...file,
          readAlloc: (size: number) => transfer(file.readAlloc(size)),
          writeAll: (bytes: Uint8Array) => transfer(file.writeAll(bytes)),
        };
      }),
  });
}

test.skipIf(process.platform === "win32").each(["read", "write"])(
  "interrupting a blocked FIFO %s does not start close before the transfer finishes",
  async (operation) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { path, peer } = yield* openPipe();
        if (operation === "write") fillPipe(peer);

        const started = yield* Latch.make();
        const events: string[] = [];
        const work =
          operation === "read"
            ? readBytes(path).pipe(Stream.take(1), Stream.runDrain)
            : writeBytes(path, Stream.make(Uint8Array.of(1)));
        const worker = yield* Effect.forkChild(
          work.pipe(Effect.provideService(FileSystem.FileSystem, observe(fs, started, events)))
        );

        const unblock = Effect.sync(() => {
          if (operation === "read") writeSync(peer, Buffer.of(1));
          else readSync(peer, Buffer.alloc(65_536));
        });
        const interrupt = Effect.gen(function* () {
          yield* started.await.pipe(Effect.timeout("2 seconds"));
          // Give the platform an I/O turn for its positional-to-sequential retry.
          yield* fs.stat(path);
          worker.interruptUnsafe();
          yield* fs.stat(path);
          expect(events).toEqual([]);
          expect(worker.pollUnsafe()).toBeUndefined();
        });
        yield* interrupt.pipe(Effect.ensuring(unblock));

        const exit = yield* Fiber.await(worker);
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(events).toEqual(["transferred", "closing"]);
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
    );
  }
);
