import { Context, Effect, Scope, Stream } from "effect";
import {
  BackendError,
  BackendIOError,
  BackendService,
  BatchLimits,
  FastqWriteOptions,
} from "@genotype-ts/core/backend/common";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
// @ts-expect-error Only the single tagged backend error family is available.
import type { BackendValidationError } from "@genotype-ts/core/backend/common";
// @ts-expect-error Reader acquisition is owned by the stream.
import { createFastqReaderFromPath } from "@genotype-ts/core/backend/service";
// @ts-expect-error Byte readers are also stream-owned.
import { createFastqReaderFromBytes } from "@genotype-ts/core/backend/service";
// @ts-expect-error Raw FASTQ readers are not exported.
import type { FastqReaderHandle } from "@genotype-ts/core/backend/types";
// @ts-expect-error Raw FASTQ writers are not exported.
import type { FastqWriterHandle } from "@genotype-ts/core/backend/types";
import type { TransformOp, TransformResult } from "@genotype-ts/core/backend/kernel-types";
// @ts-expect-error Binding metadata and its decoder are private.
import { backendError } from "@genotype-ts/core/internal/backend-errors";
// @ts-expect-error Do not expose the adapter implementation.
import { checkReply } from "@genotype-ts/core/internal/backend-transport";
// @ts-expect-error The packing driver is not part of this package's public contract.
import { packFastqBatchStream } from "@genotype-ts/core/internal/fastq-packing";

class Source extends Context.Service<Source, { readonly name: string }>()("Source") {}
type Failed = { readonly upstream: string };

// TransformOp is an ambient const enum. Passing an existing value checks its
// contract without pretending an isolated-module consumer can read its members.
export function backendContract(
  backend: BackendService["Service"],
  input: Stream.Stream<FastqBatch, Failed, Source | Scope.Scope>,
  op: TransformOp,
  io: BackendIOError
) {
  const limits = BatchLimits.make({ maxRecords: 2, targetBytes: 128 });
  const options = FastqWriteOptions.make({ compress: false });
  const bytes = new Uint8Array();
  const file: Stream.Stream<FastqBatch, BackendError> = backend.readFastqBatches("reads", limits);
  const memory: Stream.Stream<FastqBatch, BackendError> = backend.readFastqBatchesFromBytes(
    bytes,
    limits
  );
  const write = backend.writeFastqBatches(input, "out", options);
  const encode = backend.encodeFastqBatches(input, options);
  const written: Effect.Effect<void, Failed | BackendError, Source | Scope.Scope> = write;
  const encoded: Effect.Effect<Uint8Array, Failed | BackendError, Source | Scope.Scope> = encode;
  const transform: Effect.Effect<TransformResult, BackendError> = backend.transformBatch(
    bytes,
    Uint32Array.of(0),
    op
  );
  // @ts-expect-error FASTQ factories cannot bypass owned streams.
  backend.createFastqReaderFromPath;
  // @ts-expect-error Byte readers cannot bypass owned streams.
  backend.createFastqReaderFromBytes;
  // @ts-expect-error Writers cannot bypass checked completion.
  backend.createFastqWriter;
  // @ts-expect-error Upstream failure cannot disappear.
  const erased: Effect.Effect<void, BackendError, Source | Scope.Scope> = write;
  // @ts-expect-error Byte encoding must also preserve the producer error.
  const erasedBytes: Effect.Effect<Uint8Array, BackendError, Source | Scope.Scope> = encode;
  // @ts-expect-error Disposing the backend must not consume the caller's scope.
  const unscoped: Effect.Effect<Uint8Array, Failed | BackendError, Source> = encode;
  // @ts-expect-error File writing must also preserve the caller's scope.
  const unscopedFile: Effect.Effect<void, Failed | BackendError, Source> = write;
  // @ts-expect-error The source's service is still required.
  const missing: Effect.Effect<void, Failed | BackendError, Scope.Scope> = write;
  // @ts-expect-error Encoding must not erase the source's service.
  const missingBytes: Effect.Effect<Uint8Array, Failed | BackendError, Scope.Scope> = encode;
  const stage: "open" | "read" | "write" | "finish" | undefined = io.stage;
  const code: number | null = io.diagnostics.rawOsCode;
  // @ts-expect-error There is no method string alongside the error tag.
  io.method;
  // @ts-expect-error Kernel names are not lifecycle stages.
  const invalidStage: BackendIOError["stage"] = "grepBatch";
  // @ts-expect-error Diagnostics are required.
  new BackendIOError({ stage: "open", message: "bad input", cause: io.cause });
  return { file, memory, written, encoded, transform, stage, code };
}
