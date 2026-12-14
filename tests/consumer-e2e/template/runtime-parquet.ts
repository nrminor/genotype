import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GenotypeString } from "@genotype-ts/core";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { SeqOps, seqops } from "@genotype-ts/core/seqops";
import { fromParquet } from "@genotype-ts/parquet";

async function* reads() {
  yield createFastqRecord({
    id: "r1",
    sequence: "ATCG",
    quality: "!I#J",
    qualityEncoding: "phred33",
  });
  yield createFastqRecord({
    id: "r2",
    sequence: "GCTA",
    quality: "K$L%",
    qualityEncoding: "phred33",
  });
}

assert.ok("fromParquet" in SeqOps);
assert.equal(SeqOps.fromParquet, fromParquet);
assert.equal(typeof seqops(reads()).writeParquet, "function");

const dir = await mkdtemp(join(tmpdir(), "genotype-parquet-consumer-"));
try {
  const path = join(dir, "reads.parquet");
  await seqops(reads())
    .toTabular({ columns: ["id", "sequence", "quality"] as const, header: false })
    .writeParquet(path);

  const records = await fromParquet(path).collect();
  const recovered = records.map((record) => {
    assert.ok("format" in record);
    assert.ok("quality" in record);
    assert.ok(record.quality instanceof GenotypeString);
    assert.ok("qualityEncoding" in record);
    return [
      record.id,
      record.format,
      record.sequence.toString(),
      record.quality.toString(),
      record.qualityEncoding,
      record.length,
    ];
  });
  assert.deepEqual(recovered, [
    ["r1", "fastq", "ATCG", "!I#J", "phred33", 4],
    ["r2", "fastq", "GCTA", "K$L%", "phred33", 4],
  ]);
  for (const compression of ["other", "constructor", "toString", "__proto__"]) {
    const rows = seqops(reads()).toTabular({
      columns: ["id", "sequence", "quality"],
      header: false,
    });
    // @ts-expect-error JavaScript can still supply non-codec names. They use the default.
    await rows.writeParquet(path, { compression });
    assert.deepEqual(
      (await fromParquet(path).collect()).map((row) => row.id),
      ["r1", "r2"]
    );
  }
  console.log("Installed Parquet extensions round-tripped public FASTQ records");
} finally {
  await rm(dir, { recursive: true, force: true });
}
