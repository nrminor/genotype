/**
 * Tests for SeqOps tabular extension methods.
 *
 * Verifies that importing @genotype-ts/tabular augments SeqOps with
 * tabular write methods (toTabular, writeTSV, writeCSV, etc.)
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { gunzipSync } from "node:zlib";
import "../../core/test/matchers";
import { createFastaRecord } from "@genotype-ts/core/constructors";
import { FileError } from "@genotype-ts/core/errors";
import { seqops } from "@genotype-ts/core/operations";
import "@genotype-ts/tabular";
import { type Fx2TabOptions, TabularOps } from "@genotype-ts/tabular/fx2tab";

const tempDir = "/tmp/genotype-seqops-ext-test";

beforeEach(() => {
  mkdirSync(tempDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function testSequences() {
  return [
    createFastaRecord({ id: "seq1", sequence: "ATCGATCG" }),
    createFastaRecord({ id: "seq2", sequence: "GCTAGCTA" }),
    createFastaRecord({ id: "seq3", sequence: "TTTTAAAA" }),
  ];
}

async function* toAsync<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

describe("SeqOps tabular extension methods", () => {
  test("toTabular() is available after importing @genotype-ts/tabular", async () => {
    const ops = seqops(toAsync(testSequences()));
    const tabular = ops.toTabular({
      columns: ["id", "sequence", "length"] as const,
      header: false,
    });
    expect(tabular).toBeDefined();
    const rows = await tabular.toArray();
    expect(rows).toHaveLength(3);
    expect(rows[0]!.id).toBe("seq1");
  });

  test("writeTSV() writes tab-separated output", async () => {
    const path = `${tempDir}/output.tsv`;
    await seqops(toAsync(testSequences())).writeTSV(path, {
      columns: ["id", "sequence", "length"] as const,
    });

    expect(existsSync(path)).toBe(true);
    const content = readFileSync(path, "utf8");
    const lines = content.trim().split("\n");
    expect(lines).toHaveLength(4); // header + 3 rows
    expect(lines[0]).toContain("id\t");
    expect(lines[1]).toContain("seq1\t");
  });

  test("writeCSV() writes comma-separated output", async () => {
    const path = `${tempDir}/output.csv`;
    await seqops(toAsync(testSequences())).writeCSV(path, {
      columns: ["id", "sequence"] as const,
    });

    expect(existsSync(path)).toBe(true);
    const content = readFileSync(path, "utf8");
    expect(content).toContain(",");
    expect(content).toContain("seq1");
  });

  test("methods chain after filter()", async () => {
    const path = `${tempDir}/filtered.tsv`;
    await seqops(toAsync(testSequences()))
      .filter({ minLength: 1 })
      .writeTSV(path, { columns: ["id", "length"] as const });

    expect(existsSync(path)).toBe(true);
    const content = readFileSync(path, "utf8");
    expect(content).toContain("seq1");
  });

  test("writes both delimited entrypoints with matching quoting and final LF", async () => {
    const path = `${tempDir}/quoted.gz`;
    const sequences = [
      createFastaRecord({ id: "row", sequence: "AC", description: 'one,"two"|three\tfour' }),
    ];
    const ops = () => seqops(toAsync(sequences));
    const options = { columns: ["id", "description"], header: false } satisfies Fx2TabOptions;
    const expected = (delimiter: string) => `row${delimiter}"one,""two""|three\tfour"\n`;

    await ops().writeTSV(path, options);
    expect(gunzipSync(readFileSync(path)).toString()).toBe(expected("\t"));
    await ops().toTabular(options).writeTSV(path);
    expect(gunzipSync(readFileSync(path)).toString()).toBe(expected("\t"));

    await ops().writeCSV(path, options);
    expect(gunzipSync(readFileSync(path)).toString()).toBe(expected(","));
    await ops().toTabular(options).writeCSV(path);
    expect(gunzipSync(readFileSync(path)).toString()).toBe(expected(","));

    await ops().writeDSV(path, "|", options);
    expect(gunzipSync(readFileSync(path)).toString()).toBe(expected("|"));
    await ops().toTabular(options).writeDSV(path, "|");
    expect(gunzipSync(readFileSync(path)).toString()).toBe(expected("|"));
  });

  test("writes JSON arrays and JSON lines without a header row", async () => {
    const path = `${tempDir}/rows.json.gz`;
    const options = { columns: ["id", "sequence"] } satisfies Fx2TabOptions;
    const rows = testSequences().map(({ id, sequence }) => {
      const text = sequence.toString();
      return {
        __raw: `${id}\t${text}`,
        __values: [id, text],
        __columns: options.columns,
        __delimiter: "\t",
        id,
        sequence: text,
      };
    });

    await seqops(toAsync(testSequences())).writeJSON(path, options);
    expect(gunzipSync(readFileSync(path)).toString()).toBe(JSON.stringify(rows));

    await seqops(toAsync(testSequences())).writeJSONL(path, options);
    expect(gunzipSync(readFileSync(path)).toString()).toBe(
      rows.map((row) => `${JSON.stringify(row)}\n`).join("")
    );
  });

  test("JSONL preserves a producer's FileError and wraps other failures once", async () => {
    const path = `${tempDir}/failed.jsonl`;
    async function* rows(failure: Error): AsyncGenerator<never> {
      throw failure;
    }

    const upstream = new FileError("source failed", "input", "read");
    await expect(new TabularOps(rows(upstream)).writeJSONL(path)).rejects.toBe(upstream);

    const cause = new Error("bad row");
    const write = new TabularOps(rows(cause)).writeJSONL(path);
    await expect(write).rejects.toBeInstanceOf(FileError);
    await expect(write).rejects.toMatchObject({
      filePath: path,
      operation: "write",
      systemError: cause,
    });
  });

  test("a formatter failure is translated without flushing an unfinished batch", async () => {
    const path = `${tempDir}/failed.tsv`;
    const failure = new Error("failed after first row");
    async function* rows() {
      const records = [createFastaRecord({ id: "row", sequence: "AC" })];
      yield* seqops(toAsync(records)).toTabular({ header: false });
      throw failure;
    }

    const write = new TabularOps(rows()).writeTSV(path);
    await expect(write).rejects.toBeInstanceOf(FileError);
    await expect(write).rejects.toThrow(`Failed to write TSV to ${path}: ${failure.message}`);
    expect(readFileSync(path)).toHaveLength(0);
  });
});
