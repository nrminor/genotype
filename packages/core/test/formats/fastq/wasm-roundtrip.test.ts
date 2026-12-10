import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { wasmLayer } from "@genotype-ts/core/backend/wasm";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { FastqParser } from "@genotype-ts/core/formats/fastq/parser";
import { FastqWriter } from "@genotype-ts/core/formats/fastq/writer";

const state = vi.hoisted(() => ({ initialized: false }));
vi.mock("#host", async (importOriginal) => {
  const host = await importOriginal<typeof import("#host")>();
  return { ...host, backendLayer: wasmLayer };
});
vi.mock("@genotype-ts/engine-wasm", async (importOriginal) => {
  const wasm = await importOriginal<{
    default: (options: { module_or_path: Uint8Array }) => Promise<unknown>;
  }>();
  return {
    ...wasm,
    default: async () => {
      const result = await wasm.default({
        module_or_path: await readFile(
          new URL("../../../../../crates/wasm-adapter/pkg/genotype_wasm_bg.wasm", import.meta.url)
        ),
      });
      state.initialized = true;
      return result;
    },
  };
});

test("WASM reader and writer preserve an empty FASTQ record between records", async () => {
  async function* input() {
    yield createFastqRecord({
      id: "first",
      sequence: "a",
      quality: ";",
      qualityEncoding: "solexa",
    });
    yield createFastqRecord({
      id: "empty",
      sequence: "",
      quality: "",
      qualityEncoding: "solexa",
    });
    yield createFastqRecord({
      id: "last",
      sequence: "C",
      quality: "I",
      qualityEncoding: "solexa",
    });
  }
  const bytes = await new FastqWriter().toBytes(input());
  expect(state.initialized, "WASM backend must be initialized").toBe(true);
  const text = new TextDecoder().decode(bytes);
  expect(text).toContain("@empty\n\n+\n\n");
  const parser = new FastqParser({ qualityEncoding: "solexa" });
  for (const variant of [text, text.replace(/\n$/, "")]) {
    const records = [];
    for await (const record of parser.parseString(variant)) records.push(record);
    expect(
      records.map((r) => [r.id, r.sequence.toString(), r.quality.toString(), r.qualityEncoding])
    ).toEqual([
      ["first", "a", ";", "solexa"],
      ["empty", "", "", "solexa"],
      ["last", "C", "I", "solexa"],
    ]);
  }
});
