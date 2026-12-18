/**
 * WebAssembly backend for genotype compute engine.
 *
 * Loads the wasm-pack output from crates/wasm-adapter/pkg/ and provides a
 * Layer<BackendService, WasmInitializationError>. The layer construction
 * is async (dynamic import + wasm init) and uses Effect.tryPromise for
 * typed initialization errors. Layer memoization in the ManagedRuntime
 * handles caching — no mutable module-level state.
 *
 * Wasm result structs are heap-allocated on the wasm side and must be
 * freed after use. Each method extracts the data it needs and calls
 * free() before returning.
 */

import { Cause, Effect, Layer, Predicate, Schema, Stream } from "effect";
import type * as Wasm from "@genotype-ts/engine-wasm";
import {
  BackendService,
  BackendUnavailableError,
  type BatchLimits,
  type FastqWriteOptions,
} from "./common";
import {
  backendError,
  decodeEncodedBytesReply,
  finishError,
  invalidReply,
  openError,
  readError,
  type Stage,
} from "../internal/backend-errors";
import * as Transport from "../internal/backend-transport";
import type {
  ClassifyResult,
  PairedReadMergeResult,
  PatternSearchResult,
  SequenceMetricsResult,
  TransformOp,
  TransformResult,
} from "./kernel-types";
import type {
  AlignmentReaderHandle,
  FastaBatch,
  FastaReaderHandle,
  FastaWriterHandle,
  FastqBatch,
  FastqSequenceSorterHandle,
  FastqSequenceSortOptions,
  PairSortOptions,
  PairedSequenceSorterHandle,
} from "./types";

export class WasmInitializationError extends Schema.TaggedError<WasmInitializationError>()(
  "WasmInitializationError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) }
) {}

type WasmModule = Wasm.WasmModule;
type WasmOwner = { free(): void };
type Wrapper<A> = Extract<WasmModule[keyof WasmModule], { readonly prototype: A }>;

const freeWasm = (owner: WasmOwner) => Effect.sync(() => owner.free());
const isOwner = Schema.is(Schema.Struct({ free: Schema.declare(Predicate.isFunction) }));

const checkOwner = Effect.fnUntraced(function* <A extends WasmOwner>(
  reply: A,
  wrapper: Wrapper<NoInfer<A>>,
  stage?: Stage
) {
  const owner = yield* Transport.checkReply(reply, isOwner, stage);
  // wasm-bindgen result constructors are private, so Schema.instanceOf cannot accept them.
  const expected = (raw: A) => raw instanceof wrapper;
  return yield* Transport.checkReply(owner, expected, stage).pipe(
    Effect.onError(() => freeWasm(owner))
  );
});

function withWasmResult<A extends WasmOwner, B>(
  invoke: () => A,
  wrapper: Wrapper<NoInfer<A>>,
  extract: (reply: A) => B
) {
  const acquire = Effect.try({ try: invoke, catch: backendError }).pipe(
    Effect.flatMap((reply) => checkOwner(reply, wrapper))
  );
  const use = (reply: A) =>
    Effect.try({ try: () => extract(reply), catch: () => invalidReply(reply) });
  return Effect.acquireUseRelease(acquire, use, freeWasm);
}

function extractFastq(batch: Wasm.WasmFastqBatch): FastqBatch {
  return {
    count: batch.count,
    nameData: batch.name_data,
    nameOffsets: batch.name_offsets,
    descriptionData: batch.description_data,
    descriptionOffsets: batch.description_offsets,
    sequenceData: batch.sequence_data,
    sequenceOffsets: batch.sequence_offsets,
    qualityData: batch.quality_data,
    qualityOffsets: batch.quality_offsets,
  };
}

const transformBatch = Effect.fn("Wasm.transformBatch")(function* (
  wasm: WasmModule,
  sequences: Uint8Array,
  offsets: Uint32Array,
  op: TransformOp
) {
  yield* Transport.checkTransform(sequences, offsets);
  const acquire = Effect.try({
    try: () => wasm.transform_batch(sequences, offsets, op),
    catch: backendError,
  }).pipe(Effect.flatMap((reply) => checkOwner(reply, wasm.TransformResult)));
  const extract = (raw: Wasm.TransformResult) => Transport.transformReply(raw, () => raw, offsets);
  return yield* Effect.acquireUseRelease(acquire, extract, freeWasm);
});

function pullFastqBatches(wasm: WasmModule, reader: Wasm.WasmFastqReader, limits: BatchLimits) {
  const acquire = Effect.try({
    try: () => reader.read_batch(limits.maxRecords, limits.targetBytes),
    catch: readError,
  }).pipe(
    Effect.flatMap((reply) =>
      reply === undefined
        ? Effect.succeed(undefined)
        : checkOwner(reply, wasm.WasmFastqBatch, "read")
    )
  );
  const extract = Effect.fnUntraced(function* (raw: Wasm.WasmFastqBatch | undefined) {
    if (raw === undefined) return yield* Cause.done();
    return yield* Transport.readerReply(raw, () => extractFastq(raw), limits);
  });
  const release = (raw: Wasm.WasmFastqBatch | undefined) => Effect.sync(() => raw?.free());
  return Stream.fromEffectRepeat(Effect.acquireUseRelease(acquire, extract, release));
}

const openFastqBatches = Effect.fn("Wasm.openFastqBatches")(function* (
  wasm: WasmModule,
  bytes: Uint8Array,
  limits: BatchLimits
) {
  const budget = yield* Transport.readLimits(limits);
  const input = yield* Transport.inputBytes(bytes);
  const acquire = Effect.try({
    try: () => new wasm.WasmFastqReader(input),
    catch: openError,
  }).pipe(Effect.flatMap((reply) => checkOwner(reply, wasm.WasmFastqReader, "open")));
  const reader = yield* Effect.acquireRelease(acquire, freeWasm);
  return pullFastqBatches(wasm, reader, budget);
});

function sendFastqBatch(writer: Wasm.WasmFastqWriter, batch: FastqBatch) {
  return writer.write_batch(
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
}

const encodeFastqBatches = Effect.fn("Wasm.encodeFastqBatches")(function* <E, R>(
  wasm: WasmModule,
  batches: Stream.Stream<FastqBatch, E, R>,
  options: FastqWriteOptions
) {
  const { compress } = yield* Transport.writeOptions(options);
  const acquire = Effect.try({
    try: () => new wasm.WasmFastqWriter(compress),
    catch: openError,
  }).pipe(Effect.flatMap((reply) => checkOwner(reply, wasm.WasmFastqWriter, "open")));
  const consume = Effect.fnUntraced(function* (writer: Wasm.WasmFastqWriter) {
    yield* Transport.writeBatches(batches, (batch) => sendFastqBatch(writer, batch));
    const reply = yield* Effect.try({ try: () => writer.finish(), catch: finishError });
    return yield* decodeEncodedBytesReply(reply);
  });
  return yield* Effect.acquireUseRelease(acquire, consume, freeWasm);
});

const extractTransform = (raw: Wasm.TransformResult): TransformResult => ({
  data: raw.data,
  offsets: raw.offsets,
});

function extractMetrics(raw: Wasm.SequenceMetricsResult): SequenceMetricsResult {
  const {
    lengths,
    gc,
    at,
    gc_skew: gcSkew,
    at_skew: atSkew,
    entropy,
    alphabet_mask: alphabetMask,
    avg_qual: avgQual,
    min_qual: minQual,
    max_qual: maxQual,
  } = raw;

  const result: SequenceMetricsResult = {};
  if (lengths !== undefined) result.lengths = lengths;
  if (gc !== undefined) result.gc = gc;
  if (at !== undefined) result.at = at;
  if (gcSkew !== undefined) result.gcSkew = gcSkew;
  if (atSkew !== undefined) result.atSkew = atSkew;
  if (entropy !== undefined) result.entropy = entropy;
  if (alphabetMask !== undefined) result.alphabetMask = alphabetMask;
  if (avgQual !== undefined) result.avgQual = avgQual;
  if (minQual !== undefined) result.minQual = minQual;
  if (maxQual !== undefined) result.maxQual = maxQual;
  return result;
}

function wrapAlignmentReader(reader: Wasm.WasmAlignmentReader): AlignmentReaderHandle {
  return {
    async readBatch(maxRecords: number) {
      const batch = reader.read_batch(maxRecords);
      if (batch === undefined) return null;
      try {
        return {
          count: batch.count,
          format: batch.format,
          qnameData: batch.qname_data,
          qnameOffsets: batch.qname_offsets,
          sequenceData: batch.sequence_data,
          sequenceOffsets: batch.sequence_offsets,
          qualityData: batch.quality_data,
          qualityOffsets: batch.quality_offsets,
          cigarData: batch.cigar_data,
          cigarOffsets: batch.cigar_offsets,
          rnameData: batch.rname_data,
          rnameOffsets: batch.rname_offsets,
          flags: batch.flags,
          positions: batch.positions,
          mappingQualities: batch.mapping_qualities,
        };
      } finally {
        batch.free();
      }
    },
    async headerText() {
      return reader.header_text();
    },
    async referenceSequences() {
      const wasmInfos = reader.reference_sequences();
      try {
        return wasmInfos.map((info) => ({ name: info.name, length: info.length }));
      } finally {
        for (const info of wasmInfos) info.free();
      }
    },
    close() {
      reader.free();
    },
  };
}

function wrapFastaReader(reader: Wasm.WasmFastaReader): FastaReaderHandle {
  return {
    async readBatch(maxRecords: number) {
      const batch = reader.read_batch(maxRecords);
      if (batch === undefined) return null;
      try {
        return {
          count: batch.count,
          nameData: batch.name_data,
          nameOffsets: batch.name_offsets,
          descriptionData: batch.description_data,
          descriptionOffsets: batch.description_offsets,
          sequenceData: batch.sequence_data,
          sequenceOffsets: batch.sequence_offsets,
        };
      } finally {
        batch.free();
      }
    },
    close() {
      reader.free();
    },
  };
}

function wrapFastaWriter(writer: Wasm.WasmFastaWriter): FastaWriterHandle {
  return {
    async writeBatch(batch: FastaBatch) {
      writer.write_batch(
        batch.nameData,
        batch.nameOffsets,
        batch.descriptionData,
        batch.descriptionOffsets,
        batch.sequenceData,
        batch.sequenceOffsets,
        batch.count
      );
    },
    async finish() {
      const result = writer.finish();
      return result ?? null;
    },
  };
}

function wrapPairedSorter(initial: Wasm.WasmPairedSequenceSorter): PairedSequenceSorterHandle {
  let sorter: Wasm.WasmPairedSequenceSorter | undefined = initial;
  const open = () => {
    if (!sorter) throw new Error("paired sorter is closed");
    return sorter;
  };
  return {
    async pushBatch(b) {
      const a = b.r1,
        c = b.r2;
      if (a.count !== c.count) throw new Error("paired FASTQ mate counts differ");
      open().push_batch(
        b.pairIdData,
        b.pairIdOffsets,
        b.r1Present,
        b.r2Present,
        b.r1DescriptionPresent,
        b.r2DescriptionPresent,
        b.r1Encoding,
        b.r2Encoding,
        a.nameData,
        a.nameOffsets,
        a.descriptionData,
        a.descriptionOffsets,
        a.sequenceData,
        a.sequenceOffsets,
        a.qualityData,
        a.qualityOffsets,
        c.nameData,
        c.nameOffsets,
        c.descriptionData,
        c.descriptionOffsets,
        c.sequenceData,
        c.sequenceOffsets,
        c.qualityData,
        c.qualityOffsets,
        a.count
      );
    },
    async finishInput() {
      open().finish_input();
    },
    async readBatch(limit) {
      const b = open().read_batch(limit);
      if (b === undefined) return null;
      let a: Wasm.WasmFastqBatch | undefined;
      let c: Wasm.WasmFastqBatch | undefined;
      try {
        a = b.take_r1();
        c = b.take_r2();
        if (!a || !c) throw new Error("Missing packed FASTQ mate");
        return {
          pairIdData: b.pair_id_data,
          pairIdOffsets: b.pair_id_offsets,
          r1Present: b.r1_present,
          r2Present: b.r2_present,
          r1DescriptionPresent: b.r1_description_present,
          r2DescriptionPresent: b.r2_description_present,
          r1Encoding: b.r1_encoding,
          r2Encoding: b.r2_encoding,
          r1: extractFastq(a),
          r2: extractFastq(c),
        };
      } finally {
        a?.free();
        c?.free();
        b.free();
      }
    },
    async close() {
      const active = sorter;
      sorter = undefined;
      if (active) {
        active.close();
        active.free();
      }
    },
  };
}

function wrapSequenceSorter(initial: Wasm.WasmFastqSequenceSorter): FastqSequenceSorterHandle {
  let sorter: Wasm.WasmFastqSequenceSorter | undefined = initial;
  const open = () => {
    if (!sorter) throw new Error("sequence sorter is closed");
    return sorter;
  };
  return {
    async pushBatch(batch) {
      open().push_batch(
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
    async finishInput() {
      open().finish_input();
    },
    async readBatch(maxRecords) {
      const batch = open().read_batch(maxRecords);
      if (batch === undefined) return null;
      try {
        return extractFastq(batch);
      } finally {
        batch.free();
      }
    },
    async close() {
      const active = sorter;
      sorter = undefined;
      active?.free();
    },
  };
}

function fileUnavailable() {
  return Effect.fail(
    new BackendUnavailableError({ message: "WASM requires in-memory input and output" })
  );
}

function requiresSpill(options: PairSortOptions | FastqSequenceSortOptions) {
  return (
    options.mode === "external" ||
    options.memoryBudget !== undefined ||
    options.tempDir !== undefined ||
    options.spillCompression !== undefined
  );
}

function spillUnavailable() {
  return new BackendUnavailableError({ message: "WASM does not support external sort settings" });
}

function buildFromModule(wasm: WasmModule) {
  return BackendService.of({
    kind: "wasm",
    grepBatch: (sequences, offsets, pattern, options) =>
      Effect.try({
        try: () =>
          wasm.grep_batch(
            sequences,
            offsets,
            pattern,
            options.maxEdits,
            options.caseInsensitive,
            options.searchBothStrands
          ),
        catch: backendError,
      }),
    findPatternBatch: (sequences, offsets, pattern, options) =>
      withWasmResult(
        () =>
          wasm.find_pattern_batch(
            sequences,
            offsets,
            pattern,
            options.maxEdits,
            options.caseInsensitive
          ),
        wasm.PatternSearchResult,
        (raw): PatternSearchResult => ({
          starts: raw.starts,
          ends: raw.ends,
          costs: raw.costs,
          matchOffsets: raw.match_offsets,
        })
      ),
    transformBatch: (sequences, offsets, op) => transformBatch(wasm, sequences, offsets, op),
    readFastqBatches: () => Stream.fromEffect(fileUnavailable()),
    readFastqBatchesFromBytes: (bytes, limits) =>
      Stream.unwrap(openFastqBatches(wasm, bytes, limits)),
    writeFastqBatches: fileUnavailable,
    encodeFastqBatches: (batches, options) => encodeFastqBatches(wasm, batches, options),
    removeGapsBatch: (sequences, offsets, gapChars) =>
      withWasmResult(
        () => wasm.remove_gaps_batch(sequences, offsets, gapChars),
        wasm.TransformResult,
        extractTransform
      ),
    replaceAmbiguousBatch: (sequences, offsets, replacement) =>
      withWasmResult(
        () => wasm.replace_ambiguous_batch(sequences, offsets, replacement),
        wasm.TransformResult,
        extractTransform
      ),
    replaceInvalidBatch: (sequences, offsets, mode, replacement) =>
      withWasmResult(
        () => wasm.replace_invalid_batch(sequences, offsets, mode, replacement),
        wasm.TransformResult,
        extractTransform
      ),
    classifyBatch: (sequences, offsets) =>
      withWasmResult(
        () => wasm.classify_batch(sequences, offsets),
        wasm.ClassifyResult,
        (raw): ClassifyResult => ({ counts: raw.counts })
      ),
    checkValidBatch: (sequences, offsets, mode) =>
      Effect.try({
        try: () => wasm.check_valid_batch(sequences, offsets, mode),
        catch: backendError,
      }),
    qualityAvgBatch: (quality, offsets, asciiOffset) =>
      Effect.try({
        try: () => wasm.quality_avg_batch(quality, offsets, asciiOffset),
        catch: backendError,
      }),
    qualityTrimBatch: (quality, offsets, asciiOffset, threshold, windowSize, trimStart, trimEnd) =>
      Effect.try({
        try: () =>
          wasm.quality_trim_batch(
            quality,
            offsets,
            asciiOffset,
            threshold,
            windowSize,
            trimStart,
            trimEnd
          ),
        catch: backendError,
      }),
    qualityBinBatch: (quality, offsets, boundaries, representatives) =>
      withWasmResult(
        () => wasm.quality_bin_batch(quality, offsets, boundaries, representatives),
        wasm.TransformResult,
        extractTransform
      ),
    sequenceMetricsBatch: (sequences, seqOffsets, quality, qualOffsets, metricFlags, asciiOffset) =>
      withWasmResult(
        () =>
          wasm.sequence_metrics_batch(
            sequences,
            seqOffsets,
            quality,
            qualOffsets,
            metricFlags,
            asciiOffset
          ),
        wasm.SequenceMetricsResult,
        extractMetrics
      ),
    translateBatch: (
      sequences,
      offsets,
      translationLut,
      startMask,
      alternativeStartMask,
      rawOptions
    ) =>
      Effect.gen(function* () {
        const options = yield* Transport.translateOptions(rawOptions);
        return yield* withWasmResult(
          () =>
            wasm.translate_batch(
              sequences,
              offsets,
              translationLut,
              startMask,
              alternativeStartMask,
              options.frameOffset,
              options.reverse,
              options.convertStartCodons,
              options.allowAlternativeStarts,
              options.trimAtFirstStop,
              options.removeStopCodons,
              options.stopCodonChar,
              options.unknownCodonChar
            ),
          wasm.TransformResult,
          extractTransform
        );
      }),
    hashBatch: (sequences, offsets, caseInsensitive) =>
      Effect.try({
        try: () => wasm.hash_batch(sequences, offsets, caseInsensitive),
        catch: backendError,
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
      rawOptions
    ) =>
      Effect.gen(function* () {
        const options = yield* Transport.mergeOptions(rawOptions);
        return yield* withWasmResult(
          () =>
            wasm.merge_paired_reads_batch(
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
              options.overlapDiffMax,
              options.minOverlap,
              options.diffPercentMax,
              options.minComparisons,
              options.overlapTiePolicy,
              options.mergeTiePolicy,
              options.maxOutputQual,
              options.qualityOnly,
              options.minBaseCorrectionDeltaQ,
              options.validateOverlap,
              options.validationPreset,
              options.correctOverlap
            ),
          wasm.PairedReadMergeResult,
          (raw): PairedReadMergeResult => ({
            status: raw.status,
            sequenceData: raw.sequence_data,
            sequenceOffsets: raw.sequence_offsets,
            qualityData: raw.quality_data,
            qualityOffsets: raw.quality_offsets,
          })
        );
      }),
    createAlignmentReaderFromPath: fileUnavailable,
    createAlignmentReaderFromBytes: (bytes) =>
      Effect.try({
        try: () => wrapAlignmentReader(new wasm.WasmAlignmentReader(bytes)),
        catch: openError,
      }),
    createFastaReaderFromPath: fileUnavailable,
    createFastaReaderFromBytes: (bytes) =>
      Effect.try({
        try: () => wrapFastaReader(new wasm.WasmFastaReader(bytes)),
        catch: openError,
      }),
    createFastaWriter: (path, compress, lineWidth) =>
      path === null
        ? Effect.try({
            try: () => wrapFastaWriter(new wasm.WasmFastaWriter(compress, lineWidth)),
            catch: openError,
          })
        : fileUnavailable(),
    createPairedSequenceSorter: (options) =>
      Effect.gen(function* () {
        const spill = yield* Effect.try({ try: () => requiresSpill(options), catch: openError });
        if (spill) return yield* spillUnavailable();
        return yield* Effect.try({
          try: () => wrapPairedSorter(new wasm.WasmPairedSequenceSorter(options.order === "desc")),
          catch: openError,
        });
      }),
    createFastqSequenceSorter: (options) =>
      Effect.gen(function* () {
        const spill = yield* Effect.try({
          try: () => requiresSpill(options) || options.codec !== undefined,
          catch: openError,
        });
        if (spill) return yield* spillUnavailable();
        const open = () =>
          new wasm.WasmFastqSequenceSorter(
            options.format === "fasta",
            options.order === "desc",
            options.dedup,
            options.by ?? "sequence",
            options.qualityEncoding ?? "phred33"
          );
        const sorter = yield* Effect.try({ try: open, catch: openError });
        return wrapSequenceSorter(sorter);
      }),
  });
}

export const makeWasmLayer = (
  readBytes?: () => Promise<Uint8Array>
): Layer.Layer<BackendService, WasmInitializationError> =>
  Layer.effect(
    BackendService,
    Effect.gen(function* () {
      const mod = yield* Effect.tryPromise({
        try: async () => {
          const m = await import("@genotype-ts/engine-wasm");
          if (readBytes) await m.default({ module_or_path: await readBytes() });
          else await m.default();
          return m;
        },
        catch: (cause) =>
          new WasmInitializationError({
            message: "Failed to initialize WASM backend",
            cause,
          }),
      });
      return buildFromModule(mod);
    })
  );

export const wasmLayer = makeWasmLayer();
