/**
 * Smoke tests for @genotype-ts/parquet
 *
 * Verifies that parquet-wasm and apache-arrow dependencies load correctly
 * and that the package can be imported.
 */

import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { initParquetWasm } from "@genotype-ts/parquet/wasm-init";
import { PARQUET_VERSION } from "@genotype-ts/parquet/version";

describe("@genotype-ts/parquet smoke tests", () => {
  test("package loads and exports version", () => {
    expect(PARQUET_VERSION).toBe("0.2.0");
  });

  test("apache-arrow can be imported", async () => {
    const arrow = await import("apache-arrow");
    expect(arrow.Table).toBeDefined();
    expect(arrow.Schema).toBeDefined();
    expect(arrow.Field).toBeDefined();
  });

  test("parquet-wasm can be loaded", () => {
    const parquet = Effect.runSync(initParquetWasm);
    expect(parquet).toBeDefined();
  });
});
