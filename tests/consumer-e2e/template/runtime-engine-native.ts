import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FastqParser, seqops } from "@genotype-ts/core";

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
