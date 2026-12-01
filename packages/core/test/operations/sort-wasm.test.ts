import { readFile } from "node:fs/promises";
import { Effect, Layer } from "effect";
import { expect, test, vi } from "vitest";
import { BackendService } from "@genotype/core/backend/common";
import { createFastaRecord, createFastqRecord } from "@genotype/core/constructors";
import { seqops } from "@genotype/core/operations";

vi.mock("@genotype/core/backend/node-native", async (importOriginal) => {
  const native = await importOriginal<typeof import("@genotype/core/backend/node-native")>();
  return {
    ...native,
    nativeLayer: Layer.effect(
      BackendService,
      Effect.fail(new native.NativeAddonNotFoundError({ message: "force WASM fallback" }))
    ),
  };
});

vi.mock("@genotype/engine-wasm", async (importOriginal) => {
  const wasm = await importOriginal<{
    default: (options: { module_or_path: Uint8Array }) => Promise<unknown>;
  }>();
  return {
    ...wasm,
    default: async () =>
      wasm.default({
        module_or_path: await readFile(
          new URL("../../../../crates/wasm-adapter/pkg/genotype_wasm_bg.wasm", import.meta.url)
        ),
      }),
  };
});

// The usual Node suite only requires the native addon. Opt in after building WASM.
test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "sort orders FASTQ by raw sequence and quality bytes on the WASM backend",
  async () => {
    async function* input() {
      yield createFastqRecord({
        id: "lowercase",
        sequence: "a",
        quality: "I",
        qualityEncoding: "phred33",
      });
      yield createFastqRecord({
        id: "high",
        sequence: "C",
        quality: "I",
        qualityEncoding: "phred33",
      });
      yield createFastqRecord({
        id: "low",
        sequence: "C",
        quality: "!",
        qualityEncoding: "phred33",
      });
    }

    const sorted = await seqops(input()).sort({ by: "sequence", order: "asc" }).collect();
    expect(sorted.map((row) => [row.id, row.sequence.toString(), row.quality.toString()])).toEqual([
      ["low", "C", "!"],
      ["high", "C", "I"],
      ["lowercase", "a", "I"],
    ]);
  }
);

test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "exact FASTA sorting preserves descriptions and does not synthesize quality",
  async () => {
    async function* input() {
      yield createFastaRecord({ id: "last", sequence: "a" });
      yield createFastaRecord({ id: "first", description: "β details", sequence: "C" });
    }

    const sorted = await seqops(input()).sort({ by: "sequence" }).collect();
    expect(
      sorted.map((row) => [row.id, row.sequence.toString(), row.description, "quality" in row])
    ).toEqual([
      ["first", "C", "β details", false],
      ["last", "a", undefined, false],
    ]);
  }
);

test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "adjacent sequence dedup keeps the first sorted record, not the first input record",
  async () => {
    async function* input() {
      yield createFastqRecord({
        id: "input-first",
        sequence: "C",
        quality: "I",
        qualityEncoding: "phred33",
      });
      yield createFastqRecord({
        id: "separate",
        sequence: "a",
        quality: "I",
        qualityEncoding: "phred33",
      });
      yield createFastqRecord({
        id: "sorted-first",
        sequence: "C",
        quality: "!",
        qualityEncoding: "phred33",
      });
    }

    const sorted = await seqops(input())
      .sort({ by: "sequence", order: "asc", dedup: "sequence" })
      .collect();
    expect(sorted.map((row) => row.id)).toEqual(["sorted-first", "separate"]);
  }
);

test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "ID ordering compares UTF-8 bytes, not locale order or header length",
  async () => {
    async function* input() {
      yield createFastaRecord({ id: "α", sequence: "A" });
      yield createFastaRecord({ id: "a", sequence: "C" });
      yield createFastaRecord({ id: "Zulu", sequence: "G" });
    }
    const rows = await seqops(input()).sort({ by: "id", order: "asc" }).collect();
    expect(rows.map((row) => row.id)).toEqual(["Zulu", "a", "α"]);
  }
);
