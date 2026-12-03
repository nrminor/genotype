import assert from "node:assert/strict";
import { FastaParser, seqops } from "@genotype-ts/core";

const input = new FastaParser().parseString(">read\nACGT\n");
await assert.rejects(seqops(input).sort().collect(), {
  _tag: "NativeAddonNotFoundError",
});
console.log("Missing promised addon rejected without fallback");
