import { Context, Effect, Scope, Stream } from "effect";
import {
  BackendError,
  BackendIOError,
  BackendService,
  BackendUnavailableError,
  BackendValidationError,
  BatchLimits,
  FastqWriteOptions,
} from "@genotype-ts/core/backend/common";
import { createFastqReaderFromPath } from "@genotype-ts/core/backend/service";
import type { FastqBatch, FastqReaderHandle } from "@genotype-ts/core/backend/types";
import type { TransformOp, TransformResult } from "@genotype-ts/core/backend/kernel-types";
// @ts-expect-error Binding metadata and its decoder are private.
import { classifyBindingFailure } from "@genotype-ts/core/internal/backend-errors";
// @ts-expect-error Do not expose the adapter implementation.
import { callBinding } from "@genotype-ts/core/internal/backend-transport";
// @ts-expect-error The packing driver is not part of this package's public contract.
import { packFastqBatchStream } from "@genotype-ts/core/internal/fastq-packing";

class Source extends Context.Service<Source, { readonly name: string }>()("Source") {}
type Failed = { readonly upstream: string };
type Legacy = BackendUnavailableError | BackendValidationError | BackendIOError;

// TransformOp is an ambient const enum. Passing an existing value checks its
// contract without pretending an isolated-module consumer can read its members.
export function backendContract(
  backend: BackendService["Service"],
  input: Stream.Stream<FastqBatch, Failed, Source | Scope.Scope>,
  op: TransformOp,
  strict: BackendError,
  legacy: BackendValidationError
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
  const old: Effect.Effect<FastqReaderHandle, Legacy> = backend.createFastqReaderFromPath("reads");
  const ordinary: Promise<FastqReaderHandle> = createFastqReaderFromPath("reads");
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
  // @ts-expect-error A legacy validation error is not a strict error.
  const invalid: BackendError = legacy;
  // @ts-expect-error InvalidReply and precise validation failures are not legacy errors.
  const narrowed: Legacy = strict;
  // @ts-expect-error The diagnostics and cause must be supplied.
  new BackendIOError({ method: "open", message: "bad input" });
  return { file, memory, written, encoded, transform, old, ordinary };
}
