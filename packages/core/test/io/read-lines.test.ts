import { Effect, Latch } from "effect";
import { expect, test, vi } from "vitest";
import { BufferError, MemoryError, StreamError } from "@genotype-ts/core/errors";
import { readLines } from "@genotype-ts/core/io/stream-utils";

const bytes = (text: string) => new TextEncoder().encode(text);

function chunks(...parts: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

async function collect(lines: AsyncIterable<string>) {
  const result: string[] = [];
  for await (const line of lines) result.push(line);
  return result;
}

test("return waits for one cancellation and keeps the lock until it settles", async () => {
  const started = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  const cancel = vi.fn(() => {
    started.openUnsafe();
    return Effect.runPromise(release.await);
  });
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes("first\nsecond\n"));
    },
    cancel,
  });
  const lines = readLines(input);
  const iterator = lines[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toBe("first");
  const closing = iterator.return?.();
  if (!closing) throw new Error("Missing iterator return");
  try {
    const first = await Promise.race([
      Effect.runPromise(started.await).then(() => "cancel"),
      closing.then(() => "exit"),
    ]);
    expect(first).toBe("cancel");
    expect(input.locked).toBe(true);
  } finally {
    release.openUnsafe();
    await closing;
  }
  expect(cancel).toHaveBeenCalledOnce();
  expect(input.locked).toBe(false);
  expect(await collect(lines)).toEqual([]);
});

test("return interrupts a pending Web read and unlocks even if cancel fails", async () => {
  const started = Latch.makeUnsafe();
  const failure = new Error("cancel failed");
  const input = new ReadableStream<Uint8Array>(
    {
      pull() {
        started.openUnsafe();
      },
      cancel: () => Promise.reject(failure),
    },
    { highWaterMark: 0 }
  );
  const iterator = readLines(input)[Symbol.asyncIterator]();
  const pending = iterator.next();
  await Effect.runPromise(started.await);
  const closing = iterator.return?.();
  await Promise.all([expect(closing).rejects.toBe(failure), expect(pending).rejects.toBe(failure)]);
  expect(input.locked).toBe(false);
});

test("a line limit stays the ordinary failure after awaiting a failed cancel", async () => {
  const started = Latch.makeUnsafe();
  const release = Latch.makeUnsafe();
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes("x".repeat(1_000_001)));
    },
    async cancel() {
      started.openUnsafe();
      await Effect.runPromise(release.await);
      throw new Error("cancel failed after line limit");
    },
  });
  const failed = expect(collect(readLines(input))).rejects.toThrow(BufferError);
  try {
    const first = await Promise.race([
      Effect.runPromise(started.await).then(() => "cancel"),
      failed.then(() => "exit"),
    ]);
    expect(first).toBe("cancel");
    expect(input.locked).toBe(true);
  } finally {
    release.openUnsafe();
    await failed;
  }
  expect(input.locked).toBe(false);
});

test("preserves split scalars, CR boundaries, blank EOF and the two-stage decoder flush", async () => {
  const smile = bytes("🙂");
  const stream = chunks(
    bytes("a\r"),
    bytes("\n"),
    smile.subarray(0, 2),
    smile.subarray(2),
    bytes("\n \t")
  );
  expect(await collect(readLines(stream))).toEqual(["a", "🙂"]);
  const malformed = chunks(bytes("a\r"), Uint8Array.of(0xf0, 0x9f));
  expect(await collect(readLines(malformed))).toEqual(["a\r", "a\r�"]);
});

test("a failed read keeps the byte offset and never flushes an incomplete line", async () => {
  const first = bytes("é\npartial");
  const input = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(first);
      },
      pull() {
        throw new Error("read failed");
      },
    },
    { highWaterMark: 0 }
  );
  const iterator = readLines(input)[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toBe("é");
  await expect(iterator.next()).rejects.toEqual(
    new StreamError("Line reading failed: read failed", "read", first.length)
  );
  expect(input.locked).toBe(false);
});

test("counts UTF-16 code units and cancels on the first oversized line", async () => {
  const exact = "🙂".repeat(500_000);
  expect(await collect(readLines(chunks(bytes(exact + "\r\n"))))).toEqual([exact]);
  const cancel = vi.fn();
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes(exact + "x\n"));
    },
    cancel,
  });
  await expect(collect(readLines(input))).rejects.toThrow(BufferError);
  expect(cancel).toHaveBeenCalledOnce();
  expect(input.locked).toBe(false);
});

test("checks memory only when resuming after line 1,000 across chunks", async () => {
  const input = chunks(bytes("a\n".repeat(999)), bytes("b\nc\n"));
  const iterator = readLines(input)[Symbol.asyncIterator]();
  const memory = process.memoryUsage();
  const usage = vi
    .spyOn(process, "memoryUsage")
    .mockReturnValue({ ...memory, heapUsed: 1_073_741_825 });
  try {
    for (let n = 1; n <= 1000; n++) {
      expect((await iterator.next()).value).toBe(n === 1000 ? "b" : "a");
    }
    await expect(iterator.next()).rejects.toThrow(MemoryError);
  } finally {
    usage.mockRestore();
    await iterator.return?.();
  }
});
