/** Whole-value Promise operations and composable streaming file terminals. */
import { Effect, FileSystem, Path, Predicate } from "effect";
import type { WriteOptions } from "@genotype-ts/core/types";
import { writeValue } from "../internal/io/files";
import { FileIOError } from "./file-reader";
import { IOLayer, PlatformLayer } from "./layers";

export { writeChunks, writeText } from "../internal/io/files";

const mapWriteError = (filePath: string) =>
  Effect.mapError(
    (cause: unknown) =>
      new FileIOError({
        message: Predicate.isError(cause) ? cause.message : String(cause),
        filePath,
        operation: "write",
        cause,
      })
  );

/** Compress the complete value before opening the destination for overwrite. */
export const writeBytes = (
  path: string,
  content: Uint8Array,
  options?: WriteOptions
): Promise<void> =>
  Effect.runPromise(
    writeValue(path, content, options).pipe(mapWriteError(path), Effect.provide(IOLayer))
  );

/** Write UTF-8 text with automatic compression based on the file extension. */
export const writeString = (path: string, content: string, options?: WriteOptions): Promise<void> =>
  writeBytes(path, new TextEncoder().encode(content), options);

/** Append string to file (creates if not exists). */
export const appendString = (path: string, content: string): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;

      const parentDir = pathService.dirname(path);
      const dirExists = yield* fs.exists(parentDir);
      if (!dirExists) {
        yield* fs.makeDirectory(parentDir, { recursive: true });
      }

      const fileExists = yield* fs.exists(path);
      if (!fileExists) {
        yield* fs.writeFile(path, new Uint8Array(0));
      }

      const file = yield* fs.open(path, { flag: "a" });
      const data = new TextEncoder().encode(content);
      yield* file.writeAll(data);
    }).pipe(mapWriteError(path), Effect.scoped, Effect.provide(PlatformLayer))
  );

/** Delete file from filesystem. Does not throw if file doesn't exist. */
export const deleteFile = (path: string): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(path);
    }).pipe(mapWriteError(path), Effect.provide(PlatformLayer))
  );
