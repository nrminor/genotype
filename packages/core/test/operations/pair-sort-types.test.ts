import { expect, test } from "vitest";
import { createFastaRecord, createFastqRecord } from "@genotype-ts/core/constructors";
import { SeqOps } from "@genotype-ts/core/operations";
import type { KeepPairOptions, PairOptions } from "@genotype-ts/core/operations";

test("paired sort exposes only valid capabilities", () => {
  const check = () => {
    const fq = SeqOps.from([
      createFastqRecord({ id: "x", sequence: "A", quality: "!", qualityEncoding: "phred33" }),
    ]);
    const fa = SeqOps.from([createFastaRecord({ id: "x", sequence: "A" })]);
    fq.pairs(fq).sort().merge();
    fq.pairs(fq).sort({ spillCompression: "lz4" }).merge();
    // @ts-expect-error memory sorting has no temporary runs
    fq.pairs(fq).sort({ mode: "memory", spillCompression: "none" });
    const mixed = fq.pairs(fq, { onUnpaired: "keep" }).sort();
    // @ts-expect-error mixed streams cannot merge
    mixed.merge();
    // @ts-expect-error mixed streams cannot interleave
    mixed.interleave();
    // @ts-expect-error FASTA pairs cannot sort
    fa.pairs(fa).sort();
    // @ts-expect-error keep requires a second input
    fq.pairs({ onUnpaired: "keep" });
    const dynamic = {} as PairOptions | KeepPairOptions;
    // @ts-expect-error dynamic policy cannot claim complete pairs
    fq.pairs(fq, dynamic).merge();
  };
  expect(check).toBeTypeOf("function");
});
