import { describe, expect, test } from "vitest";
import { Schema } from "effect";
import type { FastqBatch } from "../../../src/backend/types";
import {
  admitFastqBatch,
  checkFastqBatch,
  materializeFastqBatch,
} from "../../../src/internal/fastq-batch";

function batch(): FastqBatch {
  return {
    count: 2,
    nameData: Buffer.from("ab"),
    nameOffsets: new Uint32Array([0, 1, 2]),
    descriptionData: new Uint8Array(),
    descriptionOffsets: new Uint32Array([0, 0, 0]),
    sequenceData: Buffer.from("aC"),
    sequenceOffsets: new Uint32Array([0, 1, 2]),
    qualityData: Buffer.from("!I"),
    qualityOffsets: new Uint32Array([0, 1, 2]),
  };
}

describe("packed FASTQ boundary", () => {
  test("copies Buffer columns and does not retain offsets", () => {
    const source = batch();
    const records = admitFastqBatch(checkFastqBatch(source), "phred33");
    source.sequenceData[0] = 84;
    source.qualityData[0] = 73;
    source.nameData[0] = 122;
    source.sequenceOffsets[1] = 0;
    expect(records.map((r) => [r.id, [...r.sequence.toBytes()], [...r.quality.toBytes()]])).toEqual(
      [
        ["a", [97], [33]],
        ["b", [67], [73]],
      ]
    );
  });

  test("rejects row two before publishing any result", () => {
    const source = batch();
    source.qualityData[1] = 32;
    expect(() => admitFastqBatch(checkFastqBatch(source), "phred33")).toThrow(Schema.SchemaError);
  });

  test("operation output allows omitted IDs, but reader input does not", () => {
    const source = batch();
    source.nameData = new Uint8Array();
    source.nameOffsets = new Uint32Array([0, 0, 0]);
    const checked = checkFastqBatch(source);
    expect(materializeFastqBatch(checked, "phred33").map((r) => r.id)).toEqual(["", ""]);
    expect(() => admitFastqBatch(checked, "phred33")).toThrow(Schema.SchemaError);
  });

  test("rejects malformed UTF-8 at reader admission", () => {
    const source = batch();
    source.nameData[1] = 255;
    expect(() => admitFastqBatch(checkFastqBatch(source), "phred33")).toThrow(Schema.SchemaError);
  });

  test.each(["name", "description", "sequence", "quality"] as const)(
    "rejects malformed %s offsets",
    (name) => {
      const source = batch();
      source[`${name}Offsets`][0] = 1;
      expect(() => checkFastqBatch(source)).toThrow(Schema.SchemaError);
    }
  );
  test.each(["name", "description", "sequence", "quality"] as const)(
    "rejects wrong count, descending, out-of-bounds and nonterminal %s offsets",
    (name) => {
      for (const offsets of [
        new Uint32Array([0]),
        new Uint32Array([0, 1, 0]),
        new Uint32Array([0, 0, 0xffff]),
        new Uint32Array([0, 0, 1]),
      ]) {
        const source = batch();
        // A one-byte description makes the final case nonterminal for every column.
        if (name === "description") source.descriptionData = Buffer.from("ab");
        source[`${name}Offsets`] = offsets;
        expect(() => checkFastqBatch(source)).toThrow(Schema.SchemaError);
      }
    }
  );

  test("zero-sized batch is valid and materializes no rows", () => {
    const source = batch();
    source.count = 0;
    for (const name of ["name", "description", "sequence", "quality"] as const) {
      source[`${name}Data`] = new Uint8Array();
      source[`${name}Offsets`] = new Uint32Array([0]);
    }
    expect(admitFastqBatch(checkFastqBatch(source), "phred33")).toEqual([]);
  });
  test.each(["null", "42", "{}", "[]"])(
    "rejects malformed outer reply %s as SchemaError",
    (json) => {
      const value: unknown = JSON.parse(json);
      // The backend boundary accepts a typed reply but must still reject malformed runtime values.
      const call = Reflect.apply.bind(Reflect.apply, checkFastqBatch, undefined, [value]);
      expect(call).toThrow(Schema.SchemaError);
    }
  );
});
