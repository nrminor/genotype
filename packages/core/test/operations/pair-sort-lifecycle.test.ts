import type * as BackendService from "@genotype-ts/core/backend/service";
import { beforeEach, expect, test, vi } from "vitest";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { SeqOps } from "@genotype-ts/core/operations";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@genotype-ts/core/backend/service", async (original) => {
  const service = await original<typeof BackendService>();
  return { ...service, createPairedSequenceSorter: mocks.create };
});
const read = () =>
  createFastqRecord({ id: "x", sequence: "A", quality: "!", qualityEncoding: "phred33" });
const source = () =>
  SeqOps.from([read()])
    .pairs(SeqOps.from([] as ReturnType<typeof read>[]), { onUnpaired: "keep" })
    .sort({ mode: "memory" });
const collect = async (input: AsyncIterable<unknown>) => {
  const rows = [];
  for await (const row of input) rows.push(row);
  return rows;
};
beforeEach(() => mocks.create.mockReset());

test("does not allocate on empty input", async () => {
  const empty = SeqOps.from([] as ReturnType<typeof read>[]);
  expect(await collect(empty.pairs(empty, { onUnpaired: "keep" }).sort())).toEqual([]);
  expect(mocks.create).not.toHaveBeenCalled();
});
for (const phase of ["pushBatch", "finishInput", "readBatch"] as const) {
  test(`preserves ${phase} failure if close also fails`, async () => {
    const handle = {
      pushBatch: vi.fn().mockResolvedValue(undefined),
      finishInput: vi.fn().mockResolvedValue(undefined),
      readBatch: vi.fn().mockResolvedValue(null),
      close: vi.fn().mockRejectedValue(new Error("close")),
    };
    handle[phase].mockRejectedValue(new Error(phase));
    mocks.create.mockResolvedValue(handle);
    await expect(collect(source())).rejects.toThrow(phase);
    expect(handle.close).toHaveBeenCalledOnce();
  });
}
test("awaits close on early return", async () => {
  let release: (() => void) | undefined;
  const handle = {
    pushBatch: vi.fn().mockImplementation(async (b) => {
      handle.readBatch.mockResolvedValueOnce(b);
    }),
    finishInput: vi.fn().mockResolvedValue(undefined),
    readBatch: vi.fn().mockResolvedValue(null),
    close: vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    ),
  };
  mocks.create.mockResolvedValue(handle);
  const iterator = source()[Symbol.asyncIterator]();
  expect((await iterator.next()).done).toBe(false);
  let completed = false;
  const closing = iterator.return!().then(() => {
    completed = true;
  });
  await vi.waitFor(() => expect(handle.close).toHaveBeenCalledOnce());
  expect(completed).toBe(false);
  release!();
  await closing;
  expect(completed).toBe(true);
});

test("bounds ingress by row count", async () => {
  const handle = {
    pushBatch: vi.fn().mockResolvedValue(undefined),
    finishInput: vi.fn().mockResolvedValue(undefined),
    readBatch: vi.fn().mockResolvedValue(null),
    close: vi.fn().mockResolvedValue(undefined),
  };
  mocks.create.mockResolvedValue(handle);
  const input = Array.from({ length: 8193 }, (_, index) => ({ ...read(), id: String(index) }));
  await collect(SeqOps.from(input).pairs(SeqOps.from(input)).sort({ mode: "memory" }));
  expect(handle.pushBatch.mock.calls.map(([batch]) => batch.r1.count)).toEqual([8192, 1]);
  expect(handle.finishInput).toHaveBeenCalledOnce();
  expect(handle.close).toHaveBeenCalledOnce();
});

test("closes an allocated sorter after an input failure without flushing leftovers", async () => {
  const handle = {
    pushBatch: vi.fn().mockResolvedValue(undefined),
    finishInput: vi.fn().mockResolvedValue(undefined),
    readBatch: vi.fn().mockResolvedValue(null),
    close: vi.fn().mockResolvedValue(undefined),
  };
  mocks.create.mockResolvedValue(handle);
  const left = async function* () {
    for (let i = 0; i < 8193; i++) yield { ...read(), id: String(i) };
    throw new Error("input failure");
  };
  const right = async function* () {
    for (let i = 0; i < 8193; i++) yield { ...read(), id: String(i) };
  };
  await expect(
    collect(new SeqOps(left()).pairs(new SeqOps(right()), { onUnpaired: "keep" }).sort())
  ).rejects.toThrow("input failure");
  expect(handle.pushBatch).toHaveBeenCalledOnce();
  expect(handle.finishInput).not.toHaveBeenCalled();
  expect(handle.close).toHaveBeenCalledOnce();
});

test("bounds ingress by bytes", async () => {
  const handle = {
    pushBatch: vi.fn().mockResolvedValue(undefined),
    finishInput: vi.fn().mockResolvedValue(undefined),
    readBatch: vi.fn().mockResolvedValue(null),
    close: vi.fn().mockResolvedValue(undefined),
  };
  mocks.create.mockResolvedValue(handle);
  const sequence = "A".repeat(1_100_000);
  const quality = "!".repeat(sequence.length);
  const input = ["a", "b"].map((id) =>
    createFastqRecord({ id, sequence, quality, qualityEncoding: "phred33" })
  );
  const empty = SeqOps.from([] as ReturnType<typeof read>[]);
  await collect(SeqOps.from(input).pairs(empty, { onUnpaired: "keep" }).sort({ mode: "memory" }));
  expect(handle.pushBatch.mock.calls.map(([batch]) => batch.r1.count)).toEqual([1, 1]);
  expect(handle.close).toHaveBeenCalledOnce();
});
