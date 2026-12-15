import { mkdtemp, readdir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as nodePath from "node:path";
import { expect, test } from "vitest";
import { createFastaRecord, createFastqRecord } from "@genotype-ts/core/constructors";
import { SeqOps } from "@genotype-ts/core/operations";

const read = (id: string, sequence: string, description?: string) =>
  createFastqRecord({
    id,
    sequence,
    quality: "!".repeat(sequence.length),
    qualityEncoding: "phred33",
    description,
  });

test.each([
  { mode: "memory" },
  { memoryBudget: 1, spillCompression: "zstd" },
  { memoryBudget: 1, spillCompression: "lz4" },
  { memoryBudget: 1, spillCompression: "snappy" },
  { memoryBudget: 1, spillCompression: "none" },
] as const)("sorts complete pairs and both suffix-free orphan slots (%j)", async (options) => {
  const r1 = SeqOps.from([read("z", "T"), read("p", "C", "")]);
  const r2 = SeqOps.from([read("a", "A"), read("p", "G")]);
  const actual = [];
  for await (const pair of r1.pairs(r2, { onUnpaired: "keep" }).sort(options)) actual.push(pair);
  expect(actual.map((p) => p.id)).toEqual(["a", "p", "z"]);
  expect(actual[0]!.r1).toBeUndefined();
  expect(actual[0]!.r2!.id).toBe("a");
  expect(actual[1]!.r1!.description).toBe("");
  expect(actual[2]!.r1!.id).toBe("z");
  expect(actual[2]!.r2).toBeUndefined();
});

test("complete sorted pairs retain merge", async () => {
  const r1 = SeqOps.from([read("p/1", "AAAA")]);
  const r2 = SeqOps.from([read("p/2", "CCCC")]);
  const result = [];
  for await (const item of r1.pairs(r2).sort({ mode: "memory" }).merge()) result.push(item);
  expect(result).toHaveLength(2);
});

test.each(["asc", "desc"] as const)(
  "breaks external pair ties by quality before names (%s)",
  async (order) => {
    const high = createFastqRecord({
      id: "a",
      sequence: "C",
      quality: "I",
      qualityEncoding: "phred33",
    });
    const left = SeqOps.from([read("z", "A"), read("a", "A"), read("x", "A")]);
    const right = SeqOps.from([read("z", "C"), high, read("x", "C")]);
    const result = [];
    for await (const pair of left.pairs(right).sort({ mode: "external", memoryBudget: 1, order }))
      result.push(pair.id);
    expect(result).toEqual(order === "asc" ? ["x", "z", "a"] : ["a", "z", "x"]);
  }
);

test("preserves original IDs, empty descriptions, and per-mate quality encoding", async () => {
  const left = createFastqRecord({
    id: "a/1",
    description: "",
    sequence: "",
    quality: "",
    qualityEncoding: "phred64",
  });
  const right = createFastqRecord({
    id: "a/2",
    description: "details",
    sequence: "A",
    quality: "@",
    qualityEncoding: "solexa",
  });
  const extra = { ...left, annotation: "not canonical" };
  const rows = [];
  for await (const pair of SeqOps.from([extra])
    .pairs(SeqOps.from([{ ...right, annotation: "not canonical" }]))
    .sort({ mode: "external", memoryBudget: 1 }))
    rows.push(pair);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.id).toBe("a");
  expect(rows[0]!.r1.id).toBe("a/1");
  expect(rows[0]!.r1.description).toBe("");
  expect(rows[0]!.r1.qualityEncoding).toBe("phred64");
  expect(rows[0]!.r1.sequence.toString()).toBe("");
  expect("annotation" in rows[0]!.r1).toBe(false);
  expect(rows[0]!.r2.id).toBe("a/2");
  expect(rows[0]!.r2.description).toBe("details");
  expect(rows[0]!.r2.qualityEncoding).toBe("solexa");
});

test("external sorter removes scratch runs after close", async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "genotype-pair-sort-"));
  try {
    const left = SeqOps.from([read("c", "C"), read("a", "A"), read("b", "G")]);
    const right = SeqOps.from([] as ReturnType<typeof read>[]);
    const rows = [];
    for await (const pair of left
      .pairs(right, { onUnpaired: "keep" })
      .sort({ mode: "external", memoryBudget: 1, tempDir: dir }))
      rows.push(pair);
    expect(rows).toHaveLength(3);
    expect(await readdir(dir)).toEqual([]);
    const early = SeqOps.from([read("c", "C"), read("a", "A"), read("b", "G")]);
    for await (const _pair of early
      .pairs(right, { onUnpaired: "keep" })
      .sort({ mode: "external", memoryBudget: 1, tempDir: dir }))
      break;
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rmdir(dir);
  }
});

test("rejects keep without a second input and FASTA sorting at runtime", async () => {
  const input = SeqOps.from([createFastaRecord({ id: "x", sequence: "A" })]);
  expect(() => Reflect.apply(Reflect.get(input, "pairs"), input, [{ onUnpaired: "keep" }])).toThrow(
    /two inputs/
  );
  const paired = input.pairs(SeqOps.from([createFastaRecord({ id: "x", sequence: "A" })]));
  const sorted = Reflect.apply(Reflect.get(paired, "sort"), paired, []);
  await expect(
    (async () => {
      for await (const row of sorted) {
        throw new Error(String(row));
      }
    })()
  ).rejects.toThrow(/requires FASTQ/);
});

test("retains original sides with a suffix-free custom extractor", async () => {
  const left = SeqOps.from([read("left:p", "C"), read("left:z", "T")]);
  const right = SeqOps.from([read("right:p", "G"), read("right:a", "A")]);
  const rows = [];
  for await (const row of left
    .pairs(right, { onUnpaired: "keep", extractPairId: (id) => id.split(":")[1]! })
    .sort())
    rows.push(row);
  expect(rows.map((row) => [row.id, row.r1?.id, row.r2?.id])).toEqual([
    ["a", undefined, "right:a"],
    ["p", "left:p", "right:p"],
    ["z", "left:z", undefined],
  ]);
});
