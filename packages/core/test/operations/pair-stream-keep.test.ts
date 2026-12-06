import { describe, expect, test, vi } from "vitest";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { PairStreamProcessor } from "@genotype-ts/core/operations/pair-stream";

const read = (id: string) =>
  createFastqRecord({ id, sequence: "A", quality: "!", qualityEncoding: "phred33" });
async function* source<T>(items: T[]): AsyncIterable<T> {
  yield* items;
}
async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

describe("dual-stream keep processor (not yet exposed by SeqOps)", () => {
  test("preserves original sides and normalized IDs at EOF", async () => {
    const a = read("one-a"),
      b = read("one-b"),
      left = read("left-a"),
      right = read("right-b");
    const pairs = await collect(
      new PairStreamProcessor().processKeep(source([a, left]), source([b, right]), {
        onUnpaired: "keep",
        extractPairId: (id) => id.split("-")[0]!,
      })
    );
    expect(pairs).toEqual([
      { id: "one", r1: a, r2: b },
      { id: "left", r1: left, r2: undefined },
      { id: "right", r1: undefined, r2: right },
    ]);
  });
  test("rejects buffered same-side duplicates", async () => {
    await expect(
      collect(
        new PairStreamProcessor().processKeep(source([read("x"), read("x")]), source([]), {
          onUnpaired: "keep",
        })
      )
    ).rejects.toThrow("Duplicate R1");
  });
  test("closes both iterators on source failure without replacing it", async () => {
    const failure = new Error("source failed");
    const close1 = vi.fn(async () => {
      throw new Error("close failed");
    });
    const close2 = vi.fn(async () => ({ done: true as const, value: undefined }));
    const first = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw failure;
        },
        return: close1,
      }),
    };
    const second = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: read("x") }),
        return: close2,
      }),
    };
    await expect(
      collect(new PairStreamProcessor().processKeep(first, second, { onUnpaired: "keep" }))
    ).rejects.toBe(failure);
    expect(close1).toHaveBeenCalledOnce();
    expect(close2).toHaveBeenCalledOnce();
  });
  test("closes both owned generators when the consumer returns early", async () => {
    const closed: string[] = [];
    async function* input(side: string) {
      try {
        yield read("x");
        yield read("y");
      } finally {
        closed.push(side);
      }
    }
    const stream = new PairStreamProcessor().processKeep(input("r1"), input("r2"), {
      onUnpaired: "keep",
    });
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    expect(closed.sort()).toEqual(["r1", "r2"]);
  });
  test("enforces the existing bounded buffer", async () => {
    await expect(
      collect(
        new PairStreamProcessor().processKeep(source([read("a"), read("b")]), source([]), {
          onUnpaired: "keep",
          maxBufferSize: 1,
        })
      )
    ).rejects.toThrow("Pair buffer exceeded");
  });
});

test("closes acquired first iterator if second iterator factory throws", async () => {
  const failure = new Error("iterator factory failed");
  const close = vi.fn(async () => {
    throw new Error("close failed");
  });
  const first = {
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: true as const, value: undefined }),
      return: close,
    }),
  };
  const second = {
    [Symbol.asyncIterator](): AsyncIterator<ReturnType<typeof read>> {
      throw failure;
    },
  };
  await expect(
    collect(new PairStreamProcessor().processKeep(first, second, { onUnpaired: "keep" }))
  ).rejects.toBe(failure);
  expect(close).toHaveBeenCalledOnce();
});
