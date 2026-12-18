/**
 * Node/Bun native backend for genotype compute engine.
 *
 * Loads the platform's napi-rs addon and provides a backend layer. The layer
 * construction is synchronous (require is sync) and uses Effect.try
 * for typed initialization errors. Layer memoization in the
 * ManagedRuntime handles caching — no mutable module-level state.
 *
 * The NativeKernel interface describes the raw napi return types,
 * which differ from the kernel-types interfaces (napi marshals
 * Vec<u32> as number[], not Uint32Array). The buildFromKernel
 * function handles the type conversions at the boundary.
 */

import { createRequire } from "node:module";
import { arch, platform, report } from "node:process";
import { Effect, Layer } from "effect";
import {
  BackendService,
  BackendIOError,
  BackendUnavailableError,
  BackendValidationError,
  NativeAddonNotFoundError,
  NativeAddonLoadError,
  type BackendError,
} from "./common";
import type {
  ClassifyResult,
  PairedReadMergeOptions,
  PairedReadMergeResult,
  PatternSearchResult,
  SequenceMetricsResult,
  TransformOp,
  TransformResult,
  TranslateBatchOptions,
  ValidationMode,
} from "./kernel-types";
import type {
  AlignmentBatch,
  AlignmentReaderHandle,
  FastaBatch,
  FastaReaderHandle,
  FastaWriterHandle,
  FastqBatch,
  FastqSequenceSortOptions,
  FastqSequenceSorterHandle,
  PairBatch,
  PairSortOptions,
  PairedSequenceSorterHandle,
  FastqReaderHandle,
  FastqWriterHandle,
  ReferenceSequenceInfo,
} from "./types";

// ---------------------------------------------------------------------------

export { NativeAddonNotFoundError } from "./common";

const require = createRequire(import.meta.url);

export const nativeTarget =
  platform === "darwin" && arch === "arm64"
    ? "darwin-arm64"
    : platform === "linux" &&
        arch === "x64" &&
        (report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
          ?.glibcVersionRuntime
      ? "linux-x64-gnu"
      : undefined;

function classifyEngineError(method: string, e: unknown): BackendError {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.startsWith("[io] ")) {
    return new BackendIOError({ method, message: msg.slice(5) });
  }
  if (msg.startsWith("[validation] ")) {
    return new BackendValidationError({ method, message: msg.slice(13) });
  }
  return new BackendUnavailableError({ method, message: msg });
}

// ---------------------------------------------------------------------------

interface NapiTransformResult {
  data: Buffer;
  offsets: number[];
}

interface NapiClassifyResult {
  counts: number[];
}

interface NapiPatternSearchResult {
  starts: number[];
  ends: number[];
  costs: number[];
  matchOffsets: number[];
}

interface NapiSequenceMetricsResult {
  lengths?: number[];
  gc?: number[];
  at?: number[];
  gcSkew?: number[];
  atSkew?: number[];
  entropy?: number[];
  alphabetMask?: number[];
  avgQual?: number[];
  minQual?: number[];
  maxQual?: number[];
}

interface NapiPairedReadMergeResult {
  status: Buffer;
  sequenceData: Buffer;
  sequenceOffsets: number[];
  qualityData: Buffer;
  qualityOffsets: number[];
}

export interface NativeKernel {
  grepBatch(
    sequences: Buffer,
    offsets: Uint32Array,
    pattern: Buffer,
    maxEdits: number,
    caseInsensitive: boolean,
    searchBothStrands: boolean
  ): Buffer;
  findPatternBatch(
    sequences: Buffer,
    offsets: Uint32Array,
    pattern: Buffer,
    maxEdits: number,
    caseInsensitive: boolean
  ): NapiPatternSearchResult;
  transformBatch(sequences: Buffer, offsets: Uint32Array, op: TransformOp): NapiTransformResult;
  removeGapsBatch(sequences: Buffer, offsets: Uint32Array, gapChars: string): NapiTransformResult;
  replaceAmbiguousBatch(
    sequences: Buffer,
    offsets: Uint32Array,
    replacement: string
  ): NapiTransformResult;
  replaceInvalidBatch(
    sequences: Buffer,
    offsets: Uint32Array,
    mode: ValidationMode,
    replacement: string
  ): NapiTransformResult;
  classifyBatch(sequences: Buffer, offsets: Uint32Array): NapiClassifyResult;
  checkValidBatch(sequences: Buffer, offsets: Uint32Array, mode: ValidationMode): Buffer;
  qualityAvgBatch(quality: Buffer, offsets: Uint32Array, asciiOffset: number): number[];
  qualityTrimBatch(
    quality: Buffer,
    offsets: Uint32Array,
    asciiOffset: number,
    threshold: number,
    windowSize: number,
    trimStart: boolean,
    trimEnd: boolean
  ): number[];
  qualityBinBatch(
    quality: Buffer,
    offsets: Uint32Array,
    boundaries: Buffer,
    representatives: Buffer
  ): NapiTransformResult;
  sequenceMetricsBatch(
    sequences: Buffer,
    seqOffsets: Uint32Array,
    quality: Buffer,
    qualOffsets: Uint32Array,
    metricFlags: number,
    asciiOffset: number
  ): NapiSequenceMetricsResult;
  translateBatch(
    sequences: Buffer,
    offsets: Uint32Array,
    translationLut: Buffer,
    startMask: Buffer,
    alternativeStartMask: Buffer,
    options: TranslateBatchOptions
  ): NapiTransformResult;
  hashBatch(sequences: Buffer, offsets: Uint32Array, caseInsensitive: boolean): Buffer;
  mergePairedReadsBatch(
    pairIds: Buffer,
    pairIdOffsets: Uint32Array,
    r1Sequences: Buffer,
    r1SequenceOffsets: Uint32Array,
    r1Quality: Buffer,
    r1QualityOffsets: Uint32Array,
    r2Sequences: Buffer,
    r2SequenceOffsets: Uint32Array,
    r2Quality: Buffer,
    r2QualityOffsets: Uint32Array,
    options: PairedReadMergeOptions
  ): NapiPairedReadMergeResult;
}

interface NativeAlignmentBatch {
  count: number;
  format: string;
  qnameData: Buffer;
  qnameOffsets: number[];
  sequenceData: Buffer;
  sequenceOffsets: number[];
  qualityData: Buffer;
  qualityOffsets: number[];
  cigarData: Buffer;
  cigarOffsets: number[];
  rnameData: Buffer;
  rnameOffsets: number[];
  flags: number[];
  positions: number[];
  mappingQualities: Buffer;
}

interface NativeAlignmentReader {
  readBatch(maxRecords: number): NativeAlignmentBatch | null;
  headerText(): string;
  referenceSequences(): ReferenceSequenceInfo[];
}

interface NativeAlignmentModule {
  AlignmentReader: {
    open(path: string): NativeAlignmentReader;
    openBytes(data: Buffer): NativeAlignmentReader;
  };
}

interface NativeFastqBatch {
  count: number;
  nameData: Buffer;
  nameOffsets: number[];
  descriptionData: Buffer;
  descriptionOffsets: number[];
  sequenceData: Buffer;
  sequenceOffsets: number[];
  qualityData: Buffer;
  qualityOffsets: number[];
}

interface NativeFastqReader {
  readBatch(maxRecords: number): NativeFastqBatch | null;
}

interface NativeFastqModule {
  FastqReader: {
    open(path: string): NativeFastqReader;
    openBytes(data: Buffer): NativeFastqReader;
  };
}

interface NativeFastaBatch {
  count: number;
  nameData: Buffer;
  nameOffsets: number[];
  descriptionData: Buffer;
  descriptionOffsets: number[];
  sequenceData: Buffer;
  sequenceOffsets: number[];
}

interface NativeFastaReader {
  readBatch(maxRecords: number): NativeFastaBatch | null;
}

interface NativeFastaModule {
  FastaReader: {
    open(path: string): NativeFastaReader;
    openBytes(data: Buffer): NativeFastaReader;
  };
}

interface NativeFastqWriterModule {
  FastqWriter: {
    open(path: string, compress: boolean): NativeFastqWriter;
    openBytes(compress: boolean): NativeFastqWriter;
  };
}

interface NativeFastqWriter {
  writeBatch(
    nameData: Uint8Array,
    nameOffsets: Uint32Array,
    descriptionData: Uint8Array,
    descriptionOffsets: Uint32Array,
    sequenceData: Uint8Array,
    sequenceOffsets: Uint32Array,
    qualityData: Uint8Array,
    qualityOffsets: Uint32Array,
    count: number
  ): void;
  finish(): Buffer | null;
}

interface NativeFastqSequenceSorter {
  pushBatch(
    nameData: Uint8Array,
    nameOffsets: Uint32Array,
    descriptionData: Uint8Array,
    descriptionOffsets: Uint32Array,
    sequenceData: Uint8Array,
    sequenceOffsets: Uint32Array,
    qualityData: Uint8Array,
    qualityOffsets: Uint32Array,
    count: number
  ): Promise<void>;
  finishInput(): Promise<void>;
  readBatch(maxRecords: number): Promise<NativeFastqBatch | null>;
  close(): Promise<void>;
}

interface NativePairBatch {
  pairIdData: Buffer;
  pairIdOffsets: number[];
  r1Present: Buffer;
  r2Present: Buffer;
  r1DescriptionPresent: Buffer;
  r2DescriptionPresent: Buffer;
  r1Encoding: Buffer;
  r2Encoding: Buffer;
  r1: NativeFastqBatch;
  r2: NativeFastqBatch;
}

interface NativePairSorter {
  pushBatch(batch: NativePairBatch): Promise<void>;
  finishInput(): Promise<void>;
  readBatch(limit: number): Promise<NativePairBatch | null>;
  close(): Promise<void>;
}

interface NativePairSorterModule {
  PairedFastqSequenceSorter: {
    create(
      descending: boolean,
      memory: boolean,
      budget?: number,
      dir?: string,
      spillCompression?: string
    ): NativePairSorter;
  };
}

function toNativeFastqBatch(batch: FastqBatch): NativeFastqBatch {
  return {
    count: batch.count,
    nameData: toBufferView(batch.nameData),
    nameOffsets: Array.from(batch.nameOffsets),
    descriptionData: toBufferView(batch.descriptionData),
    descriptionOffsets: Array.from(batch.descriptionOffsets),
    sequenceData: toBufferView(batch.sequenceData),
    sequenceOffsets: Array.from(batch.sequenceOffsets),
    qualityData: toBufferView(batch.qualityData),
    qualityOffsets: Array.from(batch.qualityOffsets),
  };
}

function toNativePairBatch(batch: PairBatch): NativePairBatch {
  return {
    pairIdData: toBufferView(batch.pairIdData),
    pairIdOffsets: Array.from(batch.pairIdOffsets),
    r1Present: toBufferView(batch.r1Present),
    r2Present: toBufferView(batch.r2Present),
    r1DescriptionPresent: toBufferView(batch.r1DescriptionPresent),
    r2DescriptionPresent: toBufferView(batch.r2DescriptionPresent),
    r1Encoding: toBufferView(batch.r1Encoding),
    r2Encoding: toBufferView(batch.r2Encoding),
    r1: toNativeFastqBatch(batch.r1),
    r2: toNativeFastqBatch(batch.r2),
  };
}

function fromNativeFastqBatch(batch: NativeFastqBatch): FastqBatch {
  return {
    count: batch.count,
    nameData: batch.nameData,
    nameOffsets: Uint32Array.from(batch.nameOffsets),
    descriptionData: batch.descriptionData,
    descriptionOffsets: Uint32Array.from(batch.descriptionOffsets),
    sequenceData: batch.sequenceData,
    sequenceOffsets: Uint32Array.from(batch.sequenceOffsets),
    qualityData: batch.qualityData,
    qualityOffsets: Uint32Array.from(batch.qualityOffsets),
  };
}

function fromNativePairBatch(batch: NativePairBatch): PairBatch {
  return {
    pairIdData: batch.pairIdData,
    pairIdOffsets: Uint32Array.from(batch.pairIdOffsets),
    r1Present: batch.r1Present,
    r2Present: batch.r2Present,
    r1DescriptionPresent: batch.r1DescriptionPresent,
    r2DescriptionPresent: batch.r2DescriptionPresent,
    r1Encoding: batch.r1Encoding,
    r2Encoding: batch.r2Encoding,
    r1: fromNativeFastqBatch(batch.r1),
    r2: fromNativeFastqBatch(batch.r2),
  };
}

class NativePairSortSession implements PairedSequenceSorterHandle {
  readonly #sorter: NativePairSorter;
  #state: "idle" | "running" | "closed" = "idle";

  private constructor(sorter: NativePairSorter) {
    this.#sorter = sorter;
  }

  static open(module: NativePairSorterModule, options: PairSortOptions): NativePairSortSession {
    const sorter = module.PairedFastqSequenceSorter.create(
      options.order === "desc",
      options.mode === "memory",
      options.memoryBudget,
      options.tempDir,
      options.spillCompression
    );

    return new NativePairSortSession(sorter);
  }

  async pushBatch(batch: PairBatch): Promise<void> {
    this.#beginOperation();

    try {
      // Rust snapshots these views synchronously before submitting worker-owned data.
      await this.#sorter.pushBatch(toNativePairBatch(batch));
    } finally {
      this.#finishOperation();
    }
  }

  async finishInput(): Promise<void> {
    this.#beginOperation();

    try {
      await this.#sorter.finishInput();
    } finally {
      this.#finishOperation();
    }
  }

  async readBatch(limit: number): Promise<PairBatch | null> {
    this.#beginOperation();

    try {
      const batch = await this.#sorter.readBatch(limit);
      return batch === null ? null : fromNativePairBatch(batch);
    } finally {
      this.#finishOperation();
    }
  }

  async close(): Promise<void> {
    if (this.#state === "closed") throw new Error("paired sorter is closed");

    this.#state = "closed";
    await this.#sorter.close();
  }

  #beginOperation(): void {
    if (this.#state === "closed") throw new Error("paired sorter is closed");
    if (this.#state === "running") throw new Error("paired sorter operation already in flight");

    this.#state = "running";
  }

  #finishOperation(): void {
    if (this.#state === "running") this.#state = "idle";
  }
}

interface NativeFastqSequenceSorterModule {
  FastqSequenceSorter: {
    create(
      config: Omit<FastqSequenceSortOptions, "format" | "mode"> & {
        memory: boolean;
        fasta: boolean;
      }
    ): NativeFastqSequenceSorter;
  };
}

interface NativeFastaWriterModule {
  FastaWriter: {
    open(path: string, compress: boolean, lineWidth: number): NativeFastaWriter;
    openBytes(compress: boolean, lineWidth: number): NativeFastaWriter;
  };
}

interface NativeFastaWriter {
  writeBatch(
    nameData: Uint8Array,
    nameOffsets: Uint32Array,
    descriptionData: Uint8Array,
    descriptionOffsets: Uint32Array,
    sequenceData: Uint8Array,
    sequenceOffsets: Uint32Array,
    count: number
  ): void;
  finish(): Buffer | null;
}

// ---------------------------------------------------------------------------

function toBufferView(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function wrapTransformResult(r: NapiTransformResult): TransformResult {
  return { data: r.data, offsets: Uint32Array.from(r.offsets) };
}

function wrapClassifyResult(r: NapiClassifyResult): ClassifyResult {
  return { counts: Uint32Array.from(r.counts) };
}

function wrapPatternSearchResult(r: NapiPatternSearchResult): PatternSearchResult {
  return {
    starts: Uint32Array.from(r.starts),
    ends: Uint32Array.from(r.ends),
    costs: Uint32Array.from(r.costs),
    matchOffsets: Uint32Array.from(r.matchOffsets),
  };
}

function wrapSequenceMetricsResult(r: NapiSequenceMetricsResult): SequenceMetricsResult {
  const result: SequenceMetricsResult = {};
  if (r.lengths) result.lengths = Uint32Array.from(r.lengths);
  if (r.gc) result.gc = Float64Array.from(r.gc);
  if (r.at) result.at = Float64Array.from(r.at);
  if (r.gcSkew) result.gcSkew = Float64Array.from(r.gcSkew);
  if (r.atSkew) result.atSkew = Float64Array.from(r.atSkew);
  if (r.entropy) result.entropy = Float64Array.from(r.entropy);
  if (r.alphabetMask) result.alphabetMask = Uint32Array.from(r.alphabetMask);
  if (r.avgQual) result.avgQual = Float64Array.from(r.avgQual);
  if (r.minQual) result.minQual = Int32Array.from(r.minQual);
  if (r.maxQual) result.maxQual = Int32Array.from(r.maxQual);
  return result;
}

function wrapPairedReadMergeResult(r: NapiPairedReadMergeResult): PairedReadMergeResult {
  return {
    status: r.status,
    sequenceData: r.sequenceData,
    sequenceOffsets: Uint32Array.from(r.sequenceOffsets),
    qualityData: r.qualityData,
    qualityOffsets: Uint32Array.from(r.qualityOffsets),
  };
}

function wrapAlignmentReader(reader: NativeAlignmentReader): AlignmentReaderHandle {
  return {
    async readBatch(maxRecords: number): Promise<AlignmentBatch | null> {
      const batch = reader.readBatch(maxRecords);
      if (batch === null) return null;
      return {
        count: batch.count,
        format: batch.format,
        qnameData: batch.qnameData,
        qnameOffsets: Uint32Array.from(batch.qnameOffsets),
        sequenceData: batch.sequenceData,
        sequenceOffsets: Uint32Array.from(batch.sequenceOffsets),
        qualityData: batch.qualityData,
        qualityOffsets: Uint32Array.from(batch.qualityOffsets),
        cigarData: batch.cigarData,
        cigarOffsets: Uint32Array.from(batch.cigarOffsets),
        rnameData: batch.rnameData,
        rnameOffsets: Uint32Array.from(batch.rnameOffsets),
        flags: Uint16Array.from(batch.flags),
        positions: Int32Array.from(batch.positions),
        mappingQualities: batch.mappingQualities,
      };
    },
    async headerText(): Promise<string> {
      return reader.headerText();
    },
    async referenceSequences(): Promise<ReferenceSequenceInfo[]> {
      return reader.referenceSequences();
    },
    close() {
      // No-op: napi-rs ties the reader's lifetime to the JS garbage collector.
    },
  };
}

// ---------------------------------------------------------------------------

function wrapFastqReader(reader: NativeFastqReader): FastqReaderHandle {
  return {
    async readBatch(maxRecords: number): Promise<FastqBatch | null> {
      const batch = reader.readBatch(maxRecords);
      if (batch === null) return null;
      return {
        count: batch.count,
        nameData: batch.nameData,
        nameOffsets: Uint32Array.from(batch.nameOffsets),
        descriptionData: batch.descriptionData,
        descriptionOffsets: Uint32Array.from(batch.descriptionOffsets),
        sequenceData: batch.sequenceData,
        sequenceOffsets: Uint32Array.from(batch.sequenceOffsets),
        qualityData: batch.qualityData,
        qualityOffsets: Uint32Array.from(batch.qualityOffsets),
      };
    },
    close() {},
  };
}

function wrapFastaReader(reader: NativeFastaReader): FastaReaderHandle {
  return {
    async readBatch(maxRecords: number): Promise<FastaBatch | null> {
      const batch = reader.readBatch(maxRecords);
      if (batch === null) return null;
      return {
        count: batch.count,
        nameData: batch.nameData,
        nameOffsets: Uint32Array.from(batch.nameOffsets),
        descriptionData: batch.descriptionData,
        descriptionOffsets: Uint32Array.from(batch.descriptionOffsets),
        sequenceData: batch.sequenceData,
        sequenceOffsets: Uint32Array.from(batch.sequenceOffsets),
      };
    },
    close() {},
  };
}

function wrapFastqWriter(writer: NativeFastqWriter): FastqWriterHandle {
  return {
    async writeBatch(batch: FastqBatch): Promise<void> {
      writer.writeBatch(
        batch.nameData,
        batch.nameOffsets,
        batch.descriptionData,
        batch.descriptionOffsets,
        batch.sequenceData,
        batch.sequenceOffsets,
        batch.qualityData,
        batch.qualityOffsets,
        batch.count
      );
    },
    async finish(): Promise<Uint8Array | null> {
      return writer.finish();
    },
  };
}

function wrapFastqSequenceSorter(sorter: NativeFastqSequenceSorter): FastqSequenceSorterHandle {
  return {
    async pushBatch(batch: FastqBatch): Promise<void> {
      await sorter.pushBatch(
        batch.nameData,
        batch.nameOffsets,
        batch.descriptionData,
        batch.descriptionOffsets,
        batch.sequenceData,
        batch.sequenceOffsets,
        batch.qualityData,
        batch.qualityOffsets,
        batch.count
      );
    },
    async finishInput(): Promise<void> {
      await sorter.finishInput();
    },
    async readBatch(maxRecords: number): Promise<FastqBatch | null> {
      const batch = await sorter.readBatch(maxRecords);
      if (batch === null) return null;
      return {
        count: batch.count,
        nameData: batch.nameData,
        nameOffsets: Uint32Array.from(batch.nameOffsets),
        descriptionData: batch.descriptionData,
        descriptionOffsets: Uint32Array.from(batch.descriptionOffsets),
        sequenceData: batch.sequenceData,
        sequenceOffsets: Uint32Array.from(batch.sequenceOffsets),
        qualityData: batch.qualityData,
        qualityOffsets: Uint32Array.from(batch.qualityOffsets),
      };
    },
    async close() {
      await sorter.close();
    },
  };
}

function wrapFastaWriter(writer: NativeFastaWriter): FastaWriterHandle {
  return {
    async writeBatch(batch: FastaBatch): Promise<void> {
      writer.writeBatch(
        batch.nameData,
        batch.nameOffsets,
        batch.descriptionData,
        batch.descriptionOffsets,
        batch.sequenceData,
        batch.sequenceOffsets,
        batch.count
      );
    },
    async finish(): Promise<Uint8Array | null> {
      return writer.finish();
    },
  };
}

function buildFromKernel(
  k: NativeKernel,
  alignment: NativeAlignmentModule | undefined,
  fastqMod: NativeFastqModule | undefined,
  fastaMod: NativeFastaModule | undefined,
  fastqWriterMod: NativeFastqWriterModule | undefined,
  fastaWriterMod: NativeFastaWriterModule | undefined,
  fastqSequenceSorterMod: NativeFastqSequenceSorterModule | undefined,
  pairSorterMod: NativePairSorterModule | undefined
) {
  const unavailable = (method: string) =>
    Effect.fail(
      new BackendUnavailableError({
        method,
        message: `node-native backend does not support ${method}`,
      })
    );

  return BackendService.of({
    kind: "node-native",
    grepBatch: (sequences, offsets, pattern, options) =>
      Effect.try({
        try: () =>
          k.grepBatch(
            toBufferView(sequences),
            offsets,
            toBufferView(pattern),
            options.maxEdits,
            options.caseInsensitive,
            options.searchBothStrands
          ),
        catch: (e) => classifyEngineError("grepBatch", e),
      }),
    findPatternBatch: (sequences, offsets, pattern, options) =>
      Effect.try({
        try: () =>
          wrapPatternSearchResult(
            k.findPatternBatch(
              toBufferView(sequences),
              offsets,
              toBufferView(pattern),
              options.maxEdits,
              options.caseInsensitive
            )
          ),
        catch: (e) => classifyEngineError("findPatternBatch", e),
      }),
    transformBatch: (sequences, offsets, op) =>
      Effect.try({
        try: () => wrapTransformResult(k.transformBatch(toBufferView(sequences), offsets, op)),
        catch: (e) => classifyEngineError("transformBatch", e),
      }),
    removeGapsBatch: (sequences, offsets, gapChars) =>
      Effect.try({
        try: () =>
          wrapTransformResult(k.removeGapsBatch(toBufferView(sequences), offsets, gapChars)),
        catch: (e) => classifyEngineError("removeGapsBatch", e),
      }),
    replaceAmbiguousBatch: (sequences, offsets, replacement) =>
      Effect.try({
        try: () =>
          wrapTransformResult(
            k.replaceAmbiguousBatch(toBufferView(sequences), offsets, replacement)
          ),
        catch: (e) => classifyEngineError("replaceAmbiguousBatch", e),
      }),
    replaceInvalidBatch: (sequences, offsets, mode, replacement) =>
      Effect.try({
        try: () =>
          wrapTransformResult(
            k.replaceInvalidBatch(toBufferView(sequences), offsets, mode, replacement)
          ),
        catch: (e) => classifyEngineError("replaceInvalidBatch", e),
      }),
    classifyBatch: (sequences, offsets) =>
      Effect.try({
        try: () => wrapClassifyResult(k.classifyBatch(toBufferView(sequences), offsets)),
        catch: (e) => classifyEngineError("classifyBatch", e),
      }),
    checkValidBatch: (sequences, offsets, mode) =>
      Effect.try({
        try: () => k.checkValidBatch(toBufferView(sequences), offsets, mode),
        catch: (e) => classifyEngineError("checkValidBatch", e),
      }),
    qualityAvgBatch: (quality, offsets, asciiOffset) =>
      Effect.try({
        try: () =>
          Float64Array.from(k.qualityAvgBatch(toBufferView(quality), offsets, asciiOffset)),
        catch: (e) => classifyEngineError("qualityAvgBatch", e),
      }),
    qualityTrimBatch: (quality, offsets, asciiOffset, threshold, windowSize, trimStart, trimEnd) =>
      Effect.try({
        try: () =>
          Uint32Array.from(
            k.qualityTrimBatch(
              toBufferView(quality),
              offsets,
              asciiOffset,
              threshold,
              windowSize,
              trimStart,
              trimEnd
            )
          ),
        catch: (e) => classifyEngineError("qualityTrimBatch", e),
      }),
    qualityBinBatch: (quality, offsets, boundaries, representatives) =>
      Effect.try({
        try: () =>
          wrapTransformResult(
            k.qualityBinBatch(
              toBufferView(quality),
              offsets,
              toBufferView(boundaries),
              toBufferView(representatives)
            )
          ),
        catch: (e) => classifyEngineError("qualityBinBatch", e),
      }),
    sequenceMetricsBatch: (sequences, seqOffsets, quality, qualOffsets, metricFlags, asciiOffset) =>
      Effect.try({
        try: () =>
          wrapSequenceMetricsResult(
            k.sequenceMetricsBatch(
              toBufferView(sequences),
              seqOffsets,
              toBufferView(quality),
              qualOffsets,
              metricFlags,
              asciiOffset
            )
          ),
        catch: (e) => classifyEngineError("sequenceMetricsBatch", e),
      }),
    translateBatch: (
      sequences,
      offsets,
      translationLut,
      startMask,
      alternativeStartMask,
      options
    ) =>
      Effect.try({
        try: () =>
          wrapTransformResult(
            k.translateBatch(
              toBufferView(sequences),
              offsets,
              toBufferView(translationLut),
              toBufferView(startMask),
              toBufferView(alternativeStartMask),
              options
            )
          ),
        catch: (e) => classifyEngineError("translateBatch", e),
      }),
    hashBatch: (sequences, offsets, caseInsensitive) =>
      Effect.try({
        try: () => k.hashBatch(toBufferView(sequences), offsets, caseInsensitive),
        catch: (e) => classifyEngineError("hashBatch", e),
      }),
    mergePairedReadsBatch: (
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
    ) =>
      Effect.try({
        try: () =>
          wrapPairedReadMergeResult(
            k.mergePairedReadsBatch(
              toBufferView(pairIds),
              pairIdOffsets,
              toBufferView(r1Sequences),
              r1SequenceOffsets,
              toBufferView(r1Quality),
              r1QualityOffsets,
              toBufferView(r2Sequences),
              r2SequenceOffsets,
              toBufferView(r2Quality),
              r2QualityOffsets,
              options
            )
          ),
        catch: (e) => classifyEngineError("mergePairedReadsBatch", e),
      }),
    createAlignmentReaderFromPath: (path) =>
      alignment === undefined
        ? unavailable("createAlignmentReaderFromPath")
        : Effect.try({
            try: () => wrapAlignmentReader(alignment.AlignmentReader.open(path)),
            catch: (e) => classifyEngineError("createAlignmentReaderFromPath", e),
          }),
    createAlignmentReaderFromBytes: (bytes) =>
      alignment === undefined
        ? unavailable("createAlignmentReaderFromBytes")
        : Effect.try({
            try: () =>
              wrapAlignmentReader(alignment.AlignmentReader.openBytes(toBufferView(bytes))),
            catch: (e) => classifyEngineError("createAlignmentReaderFromBytes", e),
          }),
    createFastqReaderFromPath: (path) =>
      fastqMod === undefined
        ? unavailable("createFastqReaderFromPath")
        : Effect.try({
            try: () => wrapFastqReader(fastqMod.FastqReader.open(path)),
            catch: (e) => classifyEngineError("createFastqReaderFromPath", e),
          }),
    createFastqReaderFromBytes: (bytes) =>
      fastqMod === undefined
        ? unavailable("createFastqReaderFromBytes")
        : Effect.try({
            try: () => wrapFastqReader(fastqMod.FastqReader.openBytes(toBufferView(bytes))),
            catch: (e) => classifyEngineError("createFastqReaderFromBytes", e),
          }),
    createFastaReaderFromPath: (path) =>
      fastaMod === undefined
        ? unavailable("createFastaReaderFromPath")
        : Effect.try({
            try: () => wrapFastaReader(fastaMod.FastaReader.open(path)),
            catch: (e) => classifyEngineError("createFastaReaderFromPath", e),
          }),
    createFastaReaderFromBytes: (bytes) =>
      fastaMod === undefined
        ? unavailable("createFastaReaderFromBytes")
        : Effect.try({
            try: () => wrapFastaReader(fastaMod.FastaReader.openBytes(toBufferView(bytes))),
            catch: (e) => classifyEngineError("createFastaReaderFromBytes", e),
          }),
    createFastqWriter: (path, compress) =>
      fastqWriterMod === undefined
        ? unavailable("createFastqWriter")
        : Effect.try({
            try: () =>
              path !== null
                ? wrapFastqWriter(fastqWriterMod.FastqWriter.open(path, compress))
                : wrapFastqWriter(fastqWriterMod.FastqWriter.openBytes(compress)),
            catch: (e) => classifyEngineError("createFastqWriter", e),
          }),
    createFastaWriter: (path, compress, lineWidth) =>
      fastaWriterMod === undefined
        ? unavailable("createFastaWriter")
        : Effect.try({
            try: () =>
              path !== null
                ? wrapFastaWriter(fastaWriterMod.FastaWriter.open(path, compress, lineWidth))
                : wrapFastaWriter(fastaWriterMod.FastaWriter.openBytes(compress, lineWidth)),
            catch: (e) => classifyEngineError("createFastaWriter", e),
          }),
    createPairedSequenceSorter: (options) =>
      pairSorterMod === undefined
        ? unavailable("createPairedSequenceSorter")
        : Effect.try({
            try: () => NativePairSortSession.open(pairSorterMod, options),
            catch: (e) => classifyEngineError("createPairedSequenceSorter", e),
          }),
    createFastqSequenceSorter: (options: FastqSequenceSortOptions) =>
      fastqSequenceSorterMod === undefined
        ? unavailable("createFastqSequenceSorter")
        : Effect.try({
            try: () => {
              return wrapFastqSequenceSorter(
                fastqSequenceSorterMod.FastqSequenceSorter.create({
                  order: options.order,
                  memoryBudget: options.memoryBudget,
                  tempDir: options.tempDir,
                  spillCompression: options.spillCompression,
                  dedup: options.dedup,
                  memory: options.mode === "memory",
                  fasta: options.format === "fasta",
                  by: options.by,
                  qualityEncoding: options.qualityEncoding,
                  codec: options.codec,
                })
              );
            },
            catch: (e) => classifyEngineError("createFastqSequenceSorter", e),
          }),
  });
}

// ---------------------------------------------------------------------------

type NativeBinding = NativeKernel &
  NativeAlignmentModule &
  NativeFastqModule &
  NativeFastaModule &
  NativeFastqWriterModule &
  NativeFastaWriterModule &
  NativeFastqSequenceSorterModule &
  NativePairSorterModule;

let binding: NativeBinding | undefined;

function loadNativeBinding(): NativeBinding {
  if (binding !== undefined) return binding;
  const packageName = `@genotype-ts/engine-${nativeTarget}`;
  let path: string;
  try {
    // Source checkouts build the addon alongside the generated declarations.
    path = require.resolve(`../native/index.${nativeTarget}.node`);
  } catch {
    try {
      path = require.resolve(packageName);
    } catch (cause) {
      throw new NativeAddonNotFoundError({ message: `Missing native addon ${packageName}`, cause });
    }
  }

  try {
    binding = require(path) as NativeBinding;
    return binding;
  } catch (cause) {
    throw new NativeAddonLoadError({
      message: `Failed to load native addon ${packageName}`,
      cause,
    });
  }
}

export const nativeLayer: Layer.Layer<
  BackendService,
  NativeAddonNotFoundError | NativeAddonLoadError
> = Layer.effect(
  BackendService,
  Effect.try({
    try: () => {
      const mod = loadNativeBinding();
      const kernel = mod as NativeKernel;
      const alignment = "AlignmentReader" in mod ? (mod as NativeAlignmentModule) : undefined;
      const fastqMod = "FastqReader" in mod ? (mod as NativeFastqModule) : undefined;
      const fastaMod = "FastaReader" in mod ? (mod as NativeFastaModule) : undefined;
      const fastqWriterMod = "FastqWriter" in mod ? (mod as NativeFastqWriterModule) : undefined;
      const fastaWriterMod = "FastaWriter" in mod ? (mod as NativeFastaWriterModule) : undefined;
      const fastqSequenceSorterMod =
        "FastqSequenceSorter" in mod ? (mod as NativeFastqSequenceSorterModule) : undefined;
      return buildFromKernel(
        kernel,
        alignment,
        fastqMod,
        fastaMod,
        fastqWriterMod,
        fastaWriterMod,
        fastqSequenceSorterMod,
        "PairedFastqSequenceSorter" in mod ? (mod as NativePairSorterModule) : undefined
      );
    },
    catch: (cause) =>
      cause instanceof NativeAddonNotFoundError || cause instanceof NativeAddonLoadError
        ? cause
        : new NativeAddonLoadError({ message: "Failed to initialize native backend", cause }),
  })
);

// ---------------------------------------------------------------------------

/**
 * Internal synchronous access to the native kernel.
 *
 * This exists only for rare synchronous helper paths that cannot be
 * made async without a larger public API change. New production code
 * should use BackendService via the Effect runtime.
 */
export function getNodeNativeKernelSync(): NativeKernel | undefined {
  if (nativeTarget === undefined) return undefined;
  try {
    return loadNativeBinding();
  } catch {
    return undefined;
  }
}
