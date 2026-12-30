import assert from "node:assert/strict";
import {
  FastaParser,
  seqops,
  SeqOps,
  createFastaRecord,
  createAlignmentRecord,
} from "@genotype-ts/core";
import { NativeAddonNotFoundError } from "@genotype-ts/core/backend";
import { Schema } from "effect";

import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = await mkdtemp(join(tmpdir(), "genotype-no-addon-"));
try {
  const f = createFastaRecord({ id: "f", sequence: "AACG" });
  await SeqOps.from([f])
    .enumerate()
    .transform({})
    .map(() => f)
    .writeFastq(join(dir, "no-addon.fq"));
  assert.equal(await readFile(join(dir, "no-addon.fq"), "utf8"), "@f\nAACG\n+\nIIII\n");
  const sam = createAlignmentRecord({
    format: "sam",
    id: "r",
    flag: 0,
    referenceSequence: "ref",
    mappingQuality: 60,
    position: 10,
    cigar: "1S3M",
    sequence: "AACG",
    quality: "!I#J",
    qualityEncoding: "phred33",
  });
  const [r] = await SeqOps.from([sam]).transform({ trimSoftClips: true }).collect();
  assert.equal(String(r?.quality), "I#J");

  await assert.rejects(
    SeqOps.from([f]).transform({ reverse: true }).collect(),
    Schema.is(NativeAddonNotFoundError)
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}

const input = new FastaParser().parseString(">read\nACGT\n");
await assert.rejects(seqops(input).sort().collect(), Schema.is(NativeAddonNotFoundError));
console.log("Missing promised addon rejected without fallback");
