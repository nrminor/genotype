/**
 * Backend module for genotype compute kernels.
 *
 * Re-exports the BackendService and its convenience functions for
 * operations to consume. Also re-exports types needed by consumers.
 */

export type {
  AlignmentBatch,
  AlignmentReaderHandle,
  FastqSequenceSortOptions,
  FastqSequenceSorterHandle,
  FindPatternBatchOptions,
  GrepBatchOptions,
  ReferenceSequenceInfo,
} from "./types";

export { NativeAddonNotFoundError, NativeAddonLoadError } from "./common";
export { WasmInitializationError } from "./wasm";

export {
  BackendService,
  BackendUnavailableError,
  backendRuntime,
  backendLayer,
  classifyBatch,
  transformBatch,
  grepBatch,
  findPatternBatch,
  removeGapsBatch,
  replaceAmbiguousBatch,
  replaceInvalidBatch,
  checkValidBatch,
  qualityAvgBatch,
  qualityTrimBatch,
  qualityBinBatch,
  sequenceMetricsBatch,
  translateBatch,
  hashBatch,
  createAlignmentReaderFromPath,
  createAlignmentReaderFromBytes,
  createFastqSequenceSorter,
} from "./service";
