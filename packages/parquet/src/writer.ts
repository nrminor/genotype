/**
 * Parquet writer
 *
 * Writes Fx2TabRow data to Parquet files via parquet-wasm.
 * Collects rows into an Arrow Table, converts to IPC for parquet-wasm,
 * then serializes to Parquet bytes and writes to disk.
 */

import { Effect, Match, Predicate, Stream } from "effect";
import { FileIOError } from "@genotype-ts/core/io/file-reader";
import { writeChunks } from "@genotype-ts/core/io/file-writer";
import { IOLayer } from "@genotype-ts/core/io/layers";
import type { Fx2TabRow, ColumnId } from "@genotype-ts/tabular/fx2tab";
import { collectColumns, buildArrowTable, arrowTableToIPC } from "./arrow";
import { initParquetWasm } from "./wasm-init";
import { ParquetWriteError } from "./errors";

/**
 * Options for writing Parquet files
 */
export interface ParquetWriteOptions {
  /** Compression codec (default: uncompressed) */
  compression?: "snappy" | "gzip" | "zstd" | "lz4" | "brotli" | "uncompressed";
}

/**
 * Build the Effect that serializes tabular rows to Parquet bytes.
 *
 * This is the composable Effect core — it produces Parquet bytes
 * without performing I/O, so it can be used in larger Effect pipelines.
 */
export const serializeToParquet = <Columns extends readonly (ColumnId | string)[]>(
  source: AsyncIterable<Fx2TabRow<Columns>>,
  options?: ParquetWriteOptions
): Effect.Effect<Uint8Array, ParquetWriteError> =>
  Effect.gen(function* () {
    const { columns, data } = yield* collectColumns(source);
    const arrowTable = yield* buildArrowTable(columns, data);
    const ipcBytes = yield* arrowTableToIPC(arrowTable);

    const parquetWasm = yield* initParquetWasm.pipe(
      Effect.mapError((e) => new ParquetWriteError({ message: e.message, path: "", cause: e }))
    );

    const wasmTable = yield* Effect.try({
      try: () => parquetWasm.Table.fromIPCStream(ipcBytes),
      catch: (cause) =>
        new ParquetWriteError({
          message: `Failed to create wasm table from IPC: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
          path: "",
          cause,
        }),
    });

    const codec = Match.value(options?.compression).pipe(
      Match.when("snappy", () => parquetWasm.Compression.SNAPPY),
      Match.when("gzip", () => parquetWasm.Compression.GZIP),
      Match.when("zstd", () => parquetWasm.Compression.ZSTD),
      Match.when("lz4", () => parquetWasm.Compression.LZ4),
      Match.when("brotli", () => parquetWasm.Compression.BROTLI),
      Match.orElse((_default: "uncompressed" | undefined) => undefined)
    );

    return yield* Effect.try({
      try: () => {
        const properties = Predicate.isUndefined(codec)
          ? null
          : new parquetWasm.WriterPropertiesBuilder().setCompression(codec).build();
        return parquetWasm.writeParquet(wasmTable, properties);
      },
      catch: (cause) => {
        const reason = Predicate.isError(cause) ? cause.message : String(cause);
        return new ParquetWriteError({
          message: `parquet-wasm serialization failed: ${reason}`,
          path: "",
          cause,
        });
      },
    });
    // Note: writeParquet consumes the wasm table; no .free() needed.
  });

/**
 * Write tabular rows to a Parquet file.
 *
 * Collects all rows from the source, builds an Arrow Table,
 * serializes to Parquet via parquet-wasm, and writes to disk.
 *
 * This is the public boundary — it runs the Effect pipeline and
 * returns a Promise. Pass a signal to support cancellation.
 */
export async function writeParquet<Columns extends readonly (ColumnId | string)[]>(
  source: AsyncIterable<Fx2TabRow<Columns>>,
  path: string,
  options?: ParquetWriteOptions & { signal?: AbortSignal }
): Promise<void> {
  const { signal, ...writeOptions } = options ?? {};
  const serialize = serializeToParquet(source, writeOptions).pipe(
    Effect.mapError((e) => new ParquetWriteError({ message: e.message, path, cause: e.cause }))
  );

  const save = (bytes: Uint8Array) =>
    writeChunks(path, Stream.make(bytes)).pipe(
      Effect.mapError(
        (cause) =>
          new FileIOError({ message: cause.message, filePath: path, operation: "write", cause })
      ),
      Effect.provide(IOLayer)
    );

  const program = serialize.pipe(Effect.flatMap(save));
  await Effect.runPromise(program, signal ? { signal } : undefined);
}
