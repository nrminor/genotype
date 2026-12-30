/**
 * BackendService interface and error definitions.
 *
 * Separated from service.ts to break the circular dependency between
 * the service definition and the backend layer implementations
 * (node-native.ts, wasm.ts) that both need to reference BackendService.
 */

import { Context, Effect, Layer, Schema, Stream } from "effect";
import { type BackendError, BackendUnavailableError } from "../internal/backend-errors";
import type {
  ClassifyResult,
  PatternSearchResult,
  PairedReadMergeOptions,
  PairedReadMergeResult,
  SequenceMetricsResult,
  TransformResult,
  TranslateBatchOptions,
  TransformOp,
  ValidationMode,
} from "./kernel-types";
import type {
  AlignmentReaderHandle,
  FastaReaderHandle,
  FastaWriterHandle,
  FastqBatch,
  FastqSequenceSortOptions,
  FastqSequenceSorterHandle,
  PairSortOptions,
  PairedSequenceSorterHandle,
  FindPatternBatchOptions,
  GrepBatchOptions,
} from "./types";

export { BackendError, BackendIOError, BackendUnavailableError } from "../internal/backend-errors";

export class NativeAddonNotFoundError extends Schema.TaggedError<NativeAddonNotFoundError>()(
  "NativeAddonNotFoundError",
  { message: Schema.String, cause: Schema.Defect() }
) {}

export class NativeAddonLoadError extends Schema.TaggedError<NativeAddonLoadError>()(
  "NativeAddonLoadError",
  { message: Schema.String, cause: Schema.Defect() }
) {}

const RecordLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff_fffe }));
const ByteTarget = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
);

export const BatchLimits = Schema.Struct({
  maxRecords: RecordLimit,
  targetBytes: ByteTarget,
});
export type BatchLimits = typeof BatchLimits.Type;

export const FastqWriteOptions = Schema.Struct({
  compress: Schema.Boolean,
});
export type FastqWriteOptions = typeof FastqWriteOptions.Type;

function unavailable() {
  return Effect.fail(new BackendUnavailableError({ message: "No accelerated backend available" }));
}

function unavailableStream() {
  return Stream.fromEffect(unavailable());
}

/** The full service interface for genotype compute backends. */
export class BackendService extends Context.Service<
  BackendService,
  {
    readonly kind: "node-native" | "wasm" | "none";

    grepBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      pattern: Uint8Array,
      options: GrepBatchOptions
    ): Effect.Effect<Uint8Array, BackendError>;

    findPatternBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      pattern: Uint8Array,
      options: FindPatternBatchOptions
    ): Effect.Effect<PatternSearchResult, BackendError>;

    transformBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      op: TransformOp
    ): Effect.Effect<TransformResult, BackendError>;

    removeGapsBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      gapChars: string
    ): Effect.Effect<TransformResult, BackendError>;

    replaceAmbiguousBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      replacement: string
    ): Effect.Effect<TransformResult, BackendError>;

    replaceInvalidBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      mode: ValidationMode,
      replacement: string
    ): Effect.Effect<TransformResult, BackendError>;

    classifyBatch(
      sequences: Uint8Array,
      offsets: Uint32Array
    ): Effect.Effect<ClassifyResult, BackendError>;

    checkValidBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      mode: ValidationMode
    ): Effect.Effect<Uint8Array, BackendError>;

    qualityAvgBatch(
      quality: Uint8Array,
      offsets: Uint32Array,
      asciiOffset: number
    ): Effect.Effect<Float64Array, BackendError>;

    qualityTrimBatch(
      quality: Uint8Array,
      offsets: Uint32Array,
      asciiOffset: number,
      threshold: number,
      windowSize: number,
      trimStart: boolean,
      trimEnd: boolean
    ): Effect.Effect<Uint32Array, BackendError>;

    qualityBinBatch(
      quality: Uint8Array,
      offsets: Uint32Array,
      boundaries: Uint8Array,
      representatives: Uint8Array
    ): Effect.Effect<TransformResult, BackendError>;

    sequenceMetricsBatch(
      sequences: Uint8Array,
      seqOffsets: Uint32Array,
      quality: Uint8Array,
      qualOffsets: Uint32Array,
      metricFlags: number,
      asciiOffset: number
    ): Effect.Effect<SequenceMetricsResult, BackendError>;

    translateBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      translationLut: Uint8Array,
      startMask: Uint8Array,
      alternativeStartMask: Uint8Array,
      options: TranslateBatchOptions
    ): Effect.Effect<TransformResult, BackendError>;

    hashBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      caseInsensitive: boolean
    ): Effect.Effect<Uint8Array, BackendError>;

    mergePairedReadsBatch(
      pairIds: Uint8Array,
      pairIdOffsets: Uint32Array,
      r1Sequences: Uint8Array,
      r1SequenceOffsets: Uint32Array,
      r1Quality: Uint8Array,
      r1QualityOffsets: Uint32Array,
      r2Sequences: Uint8Array,
      r2SequenceOffsets: Uint32Array,
      r2Quality: Uint8Array,
      r2QualityOffsets: Uint32Array,
      options: PairedReadMergeOptions
    ): Effect.Effect<PairedReadMergeResult, BackendError>;

    readFastqBatches(path: string, limits: BatchLimits): Stream.Stream<FastqBatch, BackendError>;

    readFastqBatchesFromBytes(
      bytes: Uint8Array,
      limits: BatchLimits
    ): Stream.Stream<FastqBatch, BackendError>;

    writeFastqBatches<E, R>(
      batches: Stream.Stream<FastqBatch, E, R>,
      path: string,
      options: FastqWriteOptions
    ): Effect.Effect<void, E | BackendError, R>;

    encodeFastqBatches<E, R>(
      batches: Stream.Stream<FastqBatch, E, R>,
      options: FastqWriteOptions
    ): Effect.Effect<Uint8Array, E | BackendError, R>;

    createAlignmentReaderFromPath(path: string): Effect.Effect<AlignmentReaderHandle, BackendError>;

    createAlignmentReaderFromBytes(
      bytes: Uint8Array
    ): Effect.Effect<AlignmentReaderHandle, BackendError>;

    createFastaReaderFromPath(path: string): Effect.Effect<FastaReaderHandle, BackendError>;

    createFastaReaderFromBytes(bytes: Uint8Array): Effect.Effect<FastaReaderHandle, BackendError>;

    createFastaWriter(
      path: string | null,
      compress: boolean,
      lineWidth: number
    ): Effect.Effect<FastaWriterHandle, BackendError>;

    createPairedSequenceSorter(
      options: PairSortOptions
    ): Effect.Effect<PairedSequenceSorterHandle, BackendError>;

    createFastqSequenceSorter(
      options: FastqSequenceSortOptions
    ): Effect.Effect<FastqSequenceSorterHandle, BackendError>;
  }
>()("@genotype-ts/BackendService") {
  static readonly NullLayer: Layer.Layer<BackendService> = Layer.succeed(
    BackendService,
    BackendService.of({
      kind: "none",
      grepBatch: unavailable,
      findPatternBatch: unavailable,
      transformBatch: unavailable,
      removeGapsBatch: unavailable,
      replaceAmbiguousBatch: unavailable,
      replaceInvalidBatch: unavailable,
      classifyBatch: unavailable,
      checkValidBatch: unavailable,
      qualityAvgBatch: unavailable,
      qualityTrimBatch: unavailable,
      qualityBinBatch: unavailable,
      sequenceMetricsBatch: unavailable,
      translateBatch: unavailable,
      hashBatch: unavailable,
      mergePairedReadsBatch: unavailable,
      readFastqBatches: unavailableStream,
      readFastqBatchesFromBytes: unavailableStream,
      writeFastqBatches: unavailable,
      encodeFastqBatches: unavailable,
      createAlignmentReaderFromPath: unavailable,
      createAlignmentReaderFromBytes: unavailable,
      createFastaReaderFromPath: unavailable,
      createFastaReaderFromBytes: unavailable,
      createFastaWriter: unavailable,
      createFastqSequenceSorter: unavailable,
      createPairedSequenceSorter: unavailable,
    })
  );
}

export type {
  BackendInvalidOffsetsError,
  BackendInvalidArgumentError,
  BackendBoundaryError,
} from "../internal/backend-errors";
