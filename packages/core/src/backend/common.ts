/**
 * BackendService interface and error definitions.
 *
 * Separated from service.ts to break the circular dependency between
 * the service definition and the backend layer implementations
 * (node-native.ts, wasm.ts) that both need to reference BackendService.
 */

import { Context, Effect, Layer, Schema, Stream } from "effect";
import {
  type BackendError,
  BackendIOError,
  BackendUnavailableError,
  BackendValidationError,
} from "../internal/backend-errors";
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
  FastqReaderHandle,
  FastqWriterHandle,
  FindPatternBatchOptions,
  GrepBatchOptions,
} from "./types";

export {
  BackendError,
  BackendIOError,
  BackendUnavailableError,
  BackendValidationError,
} from "../internal/backend-errors";

export class NativeAddonNotFoundError extends Schema.TaggedError<NativeAddonNotFoundError>()(
  "NativeAddonNotFoundError",
  { message: Schema.String, cause: Schema.Defect() }
) {}

export class NativeAddonLoadError extends Schema.TaggedError<NativeAddonLoadError>()(
  "NativeAddonLoadError",
  { message: Schema.String, cause: Schema.Defect() }
) {}

const LegacyBackendError = Schema.Union([
  BackendUnavailableError,
  BackendIOError,
  BackendValidationError,
]);
type LegacyBackendError = typeof LegacyBackendError.Type;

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
    ): Effect.Effect<Uint8Array, LegacyBackendError>;

    findPatternBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      pattern: Uint8Array,
      options: FindPatternBatchOptions
    ): Effect.Effect<PatternSearchResult, LegacyBackendError>;

    transformBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      op: TransformOp
    ): Effect.Effect<TransformResult, BackendError>;

    removeGapsBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      gapChars: string
    ): Effect.Effect<TransformResult, LegacyBackendError>;

    replaceAmbiguousBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      replacement: string
    ): Effect.Effect<TransformResult, LegacyBackendError>;

    replaceInvalidBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      mode: ValidationMode,
      replacement: string
    ): Effect.Effect<TransformResult, LegacyBackendError>;

    classifyBatch(
      sequences: Uint8Array,
      offsets: Uint32Array
    ): Effect.Effect<ClassifyResult, LegacyBackendError>;

    checkValidBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      mode: ValidationMode
    ): Effect.Effect<Uint8Array, LegacyBackendError>;

    qualityAvgBatch(
      quality: Uint8Array,
      offsets: Uint32Array,
      asciiOffset: number
    ): Effect.Effect<Float64Array, LegacyBackendError>;

    qualityTrimBatch(
      quality: Uint8Array,
      offsets: Uint32Array,
      asciiOffset: number,
      threshold: number,
      windowSize: number,
      trimStart: boolean,
      trimEnd: boolean
    ): Effect.Effect<Uint32Array, LegacyBackendError>;

    qualityBinBatch(
      quality: Uint8Array,
      offsets: Uint32Array,
      boundaries: Uint8Array,
      representatives: Uint8Array
    ): Effect.Effect<TransformResult, LegacyBackendError>;

    sequenceMetricsBatch(
      sequences: Uint8Array,
      seqOffsets: Uint32Array,
      quality: Uint8Array,
      qualOffsets: Uint32Array,
      metricFlags: number,
      asciiOffset: number
    ): Effect.Effect<SequenceMetricsResult, LegacyBackendError>;

    translateBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      translationLut: Uint8Array,
      startMask: Uint8Array,
      alternativeStartMask: Uint8Array,
      options: TranslateBatchOptions
    ): Effect.Effect<TransformResult, LegacyBackendError>;

    hashBatch(
      sequences: Uint8Array,
      offsets: Uint32Array,
      caseInsensitive: boolean
    ): Effect.Effect<Uint8Array, LegacyBackendError>;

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
    ): Effect.Effect<PairedReadMergeResult, LegacyBackendError>;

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

    createAlignmentReaderFromPath(
      path: string
    ): Effect.Effect<AlignmentReaderHandle, LegacyBackendError>;

    createAlignmentReaderFromBytes(
      bytes: Uint8Array
    ): Effect.Effect<AlignmentReaderHandle, LegacyBackendError>;

    createFastqReaderFromPath(path: string): Effect.Effect<FastqReaderHandle, LegacyBackendError>;

    createFastqReaderFromBytes(
      bytes: Uint8Array
    ): Effect.Effect<FastqReaderHandle, LegacyBackendError>;

    createFastaReaderFromPath(path: string): Effect.Effect<FastaReaderHandle, LegacyBackendError>;

    createFastaReaderFromBytes(
      bytes: Uint8Array
    ): Effect.Effect<FastaReaderHandle, LegacyBackendError>;

    createFastqWriter(
      path: string | null,
      compress: boolean
    ): Effect.Effect<FastqWriterHandle, LegacyBackendError>;

    createFastaWriter(
      path: string | null,
      compress: boolean,
      lineWidth: number
    ): Effect.Effect<FastaWriterHandle, LegacyBackendError>;

    createPairedSequenceSorter(
      options: PairSortOptions
    ): Effect.Effect<PairedSequenceSorterHandle, LegacyBackendError>;

    createFastqSequenceSorter(
      options: FastqSequenceSortOptions
    ): Effect.Effect<FastqSequenceSorterHandle, LegacyBackendError>;
  }
>()("@genotype-ts/BackendService") {
  static readonly NullLayer: Layer.Layer<BackendService> = Layer.succeed(
    BackendService,
    BackendService.of({
      kind: "none",
      grepBatch: () => unavailable("grepBatch"),
      findPatternBatch: () => unavailable("findPatternBatch"),
      transformBatch: () => unavailable("transformBatch"),
      removeGapsBatch: () => unavailable("removeGapsBatch"),
      replaceAmbiguousBatch: () => unavailable("replaceAmbiguousBatch"),
      replaceInvalidBatch: () => unavailable("replaceInvalidBatch"),
      classifyBatch: () => unavailable("classifyBatch"),
      checkValidBatch: () => unavailable("checkValidBatch"),
      qualityAvgBatch: () => unavailable("qualityAvgBatch"),
      qualityTrimBatch: () => unavailable("qualityTrimBatch"),
      qualityBinBatch: () => unavailable("qualityBinBatch"),
      sequenceMetricsBatch: () => unavailable("sequenceMetricsBatch"),
      translateBatch: () => unavailable("translateBatch"),
      hashBatch: () => unavailable("hashBatch"),
      mergePairedReadsBatch: () => unavailable("mergePairedReadsBatch"),
      readFastqBatches: () => Stream.fromEffect(unavailable("readFastqBatches")),
      readFastqBatchesFromBytes: () => Stream.fromEffect(unavailable("readFastqBatchesFromBytes")),
      writeFastqBatches: () => unavailable("writeFastqBatches"),
      encodeFastqBatches: () => unavailable("encodeFastqBatches"),
      createAlignmentReaderFromPath: () => unavailable("createAlignmentReaderFromPath"),
      createAlignmentReaderFromBytes: () => unavailable("createAlignmentReaderFromBytes"),
      createFastqReaderFromPath: () => unavailable("createFastqReaderFromPath"),
      createFastqReaderFromBytes: () => unavailable("createFastqReaderFromBytes"),
      createFastaReaderFromPath: () => unavailable("createFastaReaderFromPath"),
      createFastaReaderFromBytes: () => unavailable("createFastaReaderFromBytes"),
      createFastqWriter: () => unavailable("createFastqWriter"),
      createFastaWriter: () => unavailable("createFastaWriter"),
      createFastqSequenceSorter: () => unavailable("createFastqSequenceSorter"),
      createPairedSequenceSorter: () => unavailable("createPairedSequenceSorter"),
    })
  );
}

const unavailable = (method: string) =>
  Effect.fail(
    new BackendUnavailableError({
      method,
      message: `No accelerated backend available for ${method}`,
    })
  );
