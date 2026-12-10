import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FastqParser, seqops } from "@genotype-ts/core";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { FastqSequenceSchema } from "@genotype-ts/core/types";
import { Schema } from "effect";

const dir = await mkdtemp(join(tmpdir(), "genotype-native-smoke-"));
try {
  const path = join(dir, "reads.fastq");
  await writeFile(
    path,
    "@b\nTTTTCCCC\n+\nIIIIIIII\n@a\nAACCGGTA\n+\nIIIIIIII\n@dup\nAACCGGTA\n+\nIIIIIIII\n"
  );
  const rows = await seqops(new FastqParser().parseFile(path))
    .sort({ mode: "external", dedup: "sequence", tempDir: dir })
    .collect();
  assert.deepEqual(
    rows.map((row) => row.sequence.toString()),
    ["AACCGGTA", "TTTTCCCC"]
  );
  console.log("Installed native FASTQ read, sort, and dedup passed");
  async function* namedReads() {
    yield createFastqRecord({
      id: "first",
      sequence: "A",
      quality: "I",
      qualityEncoding: "phred33",
    });
    yield createFastqRecord({
      id: "second",
      sequence: "C",
      quality: "I",
      qualityEncoding: "phred33",
    });
  }
  const omitted = await seqops(namedReads())
    .sort({ by: "sequence", memoryBudget: 1, codec: { name: "omitted" }, dedup: "id" })
    .collect();
  assert.deepEqual(
    omitted.map((row) => [row.id, row.sequence.toString()]),
    [["", "A"]]
  );
  assert.throws(() => Schema.decodeUnknownSync(FastqSequenceSchema)(omitted[0]));
  const parser = new FastqParser();
  const left = seqops(parser.parseString("@z\nT\n+\n!\n@p/1\nC\n+\n!\n"));
  const right = seqops(parser.parseString("@a\nA\n+\n!\n@p/2\nG\n+\n!\n"));
  const pairs = [];
  for await (const pair of left
    .pairs(right, { onUnpaired: "keep" })
    .sort({ mode: "external", memoryBudget: 1, tempDir: dir }))
    pairs.push([pair.id, pair.r1?.id, pair.r2?.id]);
  assert.deepEqual(pairs, [
    ["a", undefined, "a"],
    ["p", "p/1", "p/2"],
    ["z", "z", undefined],
  ]);
  console.log("Installed native paired sorter passed");

  const matches = await seqops(new FastqParser().parseFile(path))
    .grep({ pattern: "AACCGGTT", target: "sequence", allowMismatches: 1 })
    .collect();
  assert.deepEqual(
    matches.map((row) => row.id),
    ["a", "dup"]
  );
  console.log("Installed native approximate sequence matching passed");
} finally {
  await rm(dir, { recursive: true, force: true });
}
