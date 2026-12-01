import { readFile } from "node:fs/promises";
import { Effect, Layer } from "effect";
import { expect, test, vi } from "vitest";
import { BackendService } from "@genotype/core/backend/common";
import { createFastaRecord, createFastqRecord } from "@genotype/core/constructors";
import { seqops } from "@genotype/core/operations";

const wasmMemory = vi.hoisted(() => ({ current: undefined as WebAssembly.Memory | undefined }));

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
    default: (options: { module_or_path: Uint8Array }) => Promise<{ memory: WebAssembly.Memory }>;
  }>();
  return {
    ...wasm,
    default: async () => {
      const exports = await wasm.default({
        module_or_path: await readFile(
          new URL("../../../../crates/wasm-adapter/pkg/genotype_wasm_bg.wasm", import.meta.url)
        ),
      });
      wasmMemory.current = exports.memory;
      return exports;
    },
  };
});

// The usual Node suite only requires the native addon. Opt in after building WASM.
test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "sort returns raw sequence/quality order in output that survives WASM memory growth",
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
    const memory = wasmMemory.current;
    if (!memory) throw new Error("WASM memory was not initialized");
    const oldBuffer = memory.buffer;
    memory.grow(1);
    expect(memory.buffer).not.toBe(oldBuffer);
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

    const sorted = await seqops(input()).sort().collect();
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

test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "length sorting accepts memory mode and deduplicates only adjacent output IDs",
  async () => {
    async function* input() {
      yield createFastaRecord({ id: "repeat", sequence: "AAAA" });
      yield createFastaRecord({ id: "repeat", sequence: "CC" });
      yield createFastaRecord({ id: "other", sequence: "GGG" });
      yield createFastaRecord({ id: "repeat", sequence: "T" });
    }
    const rows = await seqops(input())
      .sort({ by: "length", mode: "memory", dedup: "id" })
      .collect();
    expect(rows.map((row) => row.sequence.toString())).toEqual(["T", "GGG", "AAAA"]);
  }
);

test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "GC ordering counts S and lowercase bases over the full sequence length",
  async () => {
    async function* input() {
      yield createFastaRecord({ id: "strong", sequence: "sGc" });
      yield createFastaRecord({ id: "mixed", sequence: "GNNA" });
      yield createFastaRecord({ id: "zero", sequence: "AT" });
      yield createFastaRecord({ id: "three-quarters", sequence: "CCCA" });
      yield createFastaRecord({ id: "third", sequence: "CTT" });
    }
    const rows = await seqops(input()).sort({ by: "gc", mode: "memory" }).collect();
    expect(rows.map((row) => row.id)).toEqual([
      "zero",
      "mixed",
      "third",
      "three-quarters",
      "strong",
    ]);
  }
);

test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "mean-quality memory sort preserves the selected FASTQ encoding and payload",
  async () => {
    async function* input() {
      yield createFastqRecord({
        id: "high",
        sequence: "CC",
        quality: "SS",
        qualityEncoding: "phred64",
      });
      yield createFastqRecord({
        id: "low",
        sequence: "GG",
        quality: "@d",
        qualityEncoding: "phred64",
      });
    }
    const rows = await seqops(input())
      .sort({ by: "quality", mode: "memory", qualityEncoding: "phred64" })
      .collect();
    expect(rows.map((row) => [row.id, row.quality.toString(), row.qualityEncoding])).toEqual([
      ["low", "@d", "phred64"],
      ["high", "SS", "phred64"],
    ]);
  }
);

test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "negative Solexa scores sort before empty quality, which scores zero",
  async () => {
    async function* input() {
      yield createFastqRecord({ id: "zero", sequence: "", quality: "", qualityEncoding: "solexa" });
      yield createFastqRecord({
        id: "negative",
        sequence: "A",
        quality: "<",
        qualityEncoding: "solexa",
      });
      yield createFastqRecord({
        id: "positive",
        sequence: "A",
        quality: "A",
        qualityEncoding: "solexa",
      });
    }
    const rows = await seqops(input()).sort({ by: "quality", qualityEncoding: "solexa" }).collect();
    expect(rows.map((row) => row.id)).toEqual(["negative", "zero", "positive"]);
  }
);

test.skipIf(process.env.GENOTYPE_TEST_WASM !== "1")(
  "descending packed order reverses both the packed prefix and raw tie-break",
  async () => {
    async function* input() {
      yield createFastaRecord({ id: "ambiguous", sequence: "N" });
      yield createFastaRecord({ id: "adenine", sequence: "A" });
      yield createFastaRecord({ id: "cytosine", sequence: "C" });
    }
    const rows = await seqops(input()).sort({ by: "sequence-illumina", order: "desc" }).collect();
    expect(rows.map((row) => row.id)).toEqual(["cytosine", "ambiguous", "adenine"]);
  }
);
