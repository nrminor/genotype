import assert from "node:assert/strict";
import { FastaParser, seqops } from "@genotype-ts/core";
import { NativeAddonNotFoundError } from "@genotype-ts/core/backend";
import { Schema } from "effect";

const input = new FastaParser().parseString(">read\nACGT\n");
await assert.rejects(seqops(input).sort().collect(), Schema.is(NativeAddonNotFoundError));
console.log("Missing promised addon rejected without fallback");
