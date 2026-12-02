import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FastqParser, seqops } from "@genotype/core";

const dir = await mkdtemp(join(tmpdir(), "genotype-native-smoke-"));
try {
  const path = join(dir, "reads.fastq");
  await writeFile(path, "@b\nTT\n+\nII\n@a\nAA\n+\nII\n@dup\nAA\n+\nII\n");
  const rows = await seqops(new FastqParser().parseFile(path))
    .sort({ mode: "external", dedup: "sequence", tempDir: dir })
    .collect();
  assert.deepEqual(
    rows.map((row) => row.sequence.toString()),
    ["AA", "TT"]
  );
  console.log("Installed native FASTQ read, sort, and dedup passed");
} finally {
  await rm(dir, { recursive: true, force: true });
}
