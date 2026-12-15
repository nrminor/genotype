/**
 * Backend service wiring and runtime.
 *
 * Composes the selected host backend with the runtime environment and
 * bridges Effect-managed services into Promise-based operation code.
 *
 * The BackendService interface and error types are defined in common.ts
 * to avoid circular imports between this module and the backend
 * implementations.
 */

import { Layer, ManagedRuntime } from "effect";
import { backendLayer as hostBackendLayer } from "#host";
import type {
  PairedReadMergeOptions,
  TransformOp,
  TranslateBatchOptions,
  ValidationMode,
} from "./kernel-types";
import type {
  FastqSequenceSortOptions,
  PairSortOptions,
  FindPatternBatchOptions,
  GrepBatchOptions,
} from "./types";
import { BackendService, type NativeAddonLoadError, type NativeAddonNotFoundError } from "./common";
import type { WasmInitializationError } from "./wasm";
import { RuntimeEnvLayer } from "@genotype-ts/core/io/layers";

export {
  BackendService,
  BackendUnavailableError,
  BackendIOError,
  BackendValidationError,
  type BackendError,
} from "./common";

export const backendLayer: Layer.Layer<
  BackendService,
  NativeAddonNotFoundError | NativeAddonLoadError | WasmInitializationError
> = hostBackendLayer;

/**
 * ManagedRuntime for running backend operations from non-Effect code.
 * Layers are memoized — detection runs once, then cached.
 */
export const backendRuntime = ManagedRuntime.make(
  Layer.provideMerge(backendLayer, RuntimeEnvLayer),
  { memoMap: Layer.makeMemoMapUnsafe() }
);

/** Classify every byte in every sequence into one of 12 classes. */
export const classifyBatch = (sequences: Uint8Array, offsets: Uint32Array) =>
  backendRuntime.runPromise(BackendService.use((b) => b.classifyBatch(sequences, offsets)));

/** Apply a length-preserving byte-level transformation. */
export const transformBatch = (sequences: Uint8Array, offsets: Uint32Array, op: TransformOp) =>
  backendRuntime.runPromise(BackendService.use((b) => b.transformBatch(sequences, offsets, op)));

/** Search sequences for a pattern within an edit distance. */
export const grepBatch = (
  sequences: Uint8Array,
  offsets: Uint32Array,
  pattern: Uint8Array,
  options: GrepBatchOptions
) =>
  backendRuntime.runPromise(
    BackendService.use((b) => b.grepBatch(sequences, offsets, pattern, options))
  );

/** Find all pattern matches with positions and edit distances. */
export const findPatternBatch = (
  sequences: Uint8Array,
  offsets: Uint32Array,
  pattern: Uint8Array,
  options: FindPatternBatchOptions
) =>
  backendRuntime.runPromise(
    BackendService.use((b) => b.findPatternBatch(sequences, offsets, pattern, options))
  );

/** Remove gap characters from sequences. */
export const removeGapsBatch = (sequences: Uint8Array, offsets: Uint32Array, gapChars: string) =>
  backendRuntime.runPromise(
    BackendService.use((b) => b.removeGapsBatch(sequences, offsets, gapChars))
  );

/** Replace non-standard bases with a replacement character. */
export const replaceAmbiguousBatch = (
  sequences: Uint8Array,
  offsets: Uint32Array,
  replacement: string
) =>
  backendRuntime.runPromise(
    BackendService.use((b) => b.replaceAmbiguousBatch(sequences, offsets, replacement))
  );

/** Replace invalid bytes for a given validation mode. */
export const replaceInvalidBatch = (
  sequences: Uint8Array,
  offsets: Uint32Array,
  mode: ValidationMode,
  replacement: string
) =>
  backendRuntime.runPromise(
    BackendService.use((b) => b.replaceInvalidBatch(sequences, offsets, mode, replacement))
  );

/** Check whether all bytes are valid for a given mode. */
export const checkValidBatch = (
  sequences: Uint8Array,
  offsets: Uint32Array,
  mode: ValidationMode
) =>
  backendRuntime.runPromise(BackendService.use((b) => b.checkValidBatch(sequences, offsets, mode)));

/** Compute average quality score per sequence. */
export const qualityAvgBatch = (quality: Uint8Array, offsets: Uint32Array, asciiOffset: number) =>
  backendRuntime.runPromise(
    BackendService.use((b) => b.qualityAvgBatch(quality, offsets, asciiOffset))
  );

/** Find quality trim positions per sequence. */
export const qualityTrimBatch = (
  quality: Uint8Array,
  offsets: Uint32Array,
  asciiOffset: number,
  threshold: number,
  windowSize: number,
  trimStart: boolean,
  trimEnd: boolean
) =>
  backendRuntime.runPromise(
    BackendService.use((b) =>
      b.qualityTrimBatch(quality, offsets, asciiOffset, threshold, windowSize, trimStart, trimEnd)
    )
  );

/** Remap quality bytes into fewer bins. */
export const qualityBinBatch = (
  quality: Uint8Array,
  offsets: Uint32Array,
  boundaries: Uint8Array,
  representatives: Uint8Array
) =>
  backendRuntime.runPromise(
    BackendService.use((b) => b.qualityBinBatch(quality, offsets, boundaries, representatives))
  );

/** Compute per-sequence metrics. */
export const sequenceMetricsBatch = (
  sequences: Uint8Array,
  seqOffsets: Uint32Array,
  quality: Uint8Array,
  qualOffsets: Uint32Array,
  metricFlags: number,
  asciiOffset: number
) =>
  backendRuntime.runPromise(
    BackendService.use((b) =>
      b.sequenceMetricsBatch(sequences, seqOffsets, quality, qualOffsets, metricFlags, asciiOffset)
    )
  );

/** Translate nucleotide sequences to proteins. */
export const translateBatch = (
  sequences: Uint8Array,
  offsets: Uint32Array,
  translationLut: Uint8Array,
  startMask: Uint8Array,
  alternativeStartMask: Uint8Array,
  options: TranslateBatchOptions
) =>
  backendRuntime.runPromise(
    BackendService.use((b) =>
      b.translateBatch(sequences, offsets, translationLut, startMask, alternativeStartMask, options)
    )
  );

/** Hash every sequence with XXH3-128. */
export const hashBatch = (sequences: Uint8Array, offsets: Uint32Array, caseInsensitive: boolean) =>
  backendRuntime.runPromise(
    BackendService.use((b) => b.hashBatch(sequences, offsets, caseInsensitive))
  );

/** Merge paired FASTQ reads using overlap-aware consensus assembly. */
export const mergePairedReadsBatch = (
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
) =>
  backendRuntime.runPromise(
    BackendService.use((b) =>
      b.mergePairedReadsBatch(
        pairIds,
        pairIdOffsets,
        r1Sequences,
        r1SequenceOffsets,
        r1Quality,
        r1QualityOffsets,
        r2Sequences,
        r2SequenceOffsets,
        r2Quality,
        r2QualityOffsets,
        options
      )
    )
  );

/** Open an alignment reader from a file path. */
export const createAlignmentReaderFromPath = (path: string) =>
  backendRuntime.runPromise(BackendService.use((b) => b.createAlignmentReaderFromPath(path)));

/** Open an alignment reader from in-memory bytes. */
export const createAlignmentReaderFromBytes = (bytes: Uint8Array) =>
  backendRuntime.runPromise(BackendService.use((b) => b.createAlignmentReaderFromBytes(bytes)));

/** Open a FASTQ reader from a file path. */
export const createFastqReaderFromPath = (path: string) =>
  backendRuntime.runPromise(BackendService.use((b) => b.createFastqReaderFromPath(path)));

/** Open a FASTQ reader from in-memory bytes. */
export const createFastqReaderFromBytes = (bytes: Uint8Array) =>
  backendRuntime.runPromise(BackendService.use((b) => b.createFastqReaderFromBytes(bytes)));

/** Open a FASTA reader from a file path. */
export const createFastaReaderFromPath = (path: string) =>
  backendRuntime.runPromise(BackendService.use((b) => b.createFastaReaderFromPath(path)));

/** Open a FASTA reader from in-memory bytes. */
export const createFastaReaderFromBytes = (bytes: Uint8Array) =>
  backendRuntime.runPromise(BackendService.use((b) => b.createFastaReaderFromBytes(bytes)));

/** Create a FASTA or FASTQ sequence sorter. */
export const createFastqSequenceSorter = (options: FastqSequenceSortOptions) =>
  backendRuntime.runPromise(BackendService.use((b) => b.createFastqSequenceSorter(options)));

/** Create a paired FASTQ sorter for one consumption. */
export const createPairedSequenceSorter = (options: PairSortOptions) =>
  backendRuntime.runPromise(BackendService.use((b) => b.createPairedSequenceSorter(options)));
