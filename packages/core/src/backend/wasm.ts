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
import { decodeEncodedBytesReply } from "../internal/backend-errors";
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
  FastqReaderHandle,
  FastqSequenceSorterHandle,
  FastqWriterHandle,
} from "./types";

export class WasmInitializationError extends Schema.TaggedError<WasmInitializationError>()(
  "WasmInitializationError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) }
) {}

type WasmModule = Wasm.WasmModule;
const WasmOwner = Schema.Struct({ free: Schema.declare(Predicate.isFunction) });
const isOwner = Schema.is(WasmOwner);
const isOwnerOrEof = Schema.is(Schema.UndefinedOr(WasmOwner));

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

const freeTransform = (result: Wasm.TransformResult) => Effect.sync(() => result.free());

const transformBatch = Effect.fn("Wasm.transformBatch")(function* (
  wasm: WasmModule,
  sequences: Uint8Array,
  offsets: Uint32Array,
  op: TransformOp
) {
  yield* Transport.checkTransform(sequences, offsets);
  const transform = () => wasm.transform_batch(sequences, offsets, op);
  const acquire = Transport.callBinding("transformBatch", transform, isOwner);
  const extract = (raw: Wasm.TransformResult) => Transport.transformReply(raw, () => raw, offsets);
  return yield* Effect.acquireUseRelease(acquire, extract, freeTransform);
});

const freeReader = (reader: Wasm.WasmFastqReader) => Effect.sync(() => reader.free());
const freeBatch = (batch: Wasm.WasmFastqBatch | undefined) => Effect.sync(() => batch?.free());

function pullFastqBatches(reader: Wasm.WasmFastqReader, limits: BatchLimits) {
  const read = () => reader.read_batch(limits.maxRecords, limits.targetBytes);
  const acquire = Transport.callBinding("readBatch", read, isOwnerOrEof);
  const extract = Effect.fnUntraced(function* (raw: Wasm.WasmFastqBatch | undefined) {
    if (Predicate.isUndefined(raw)) return yield* Cause.done();
    return yield* Transport.readerReply(raw, () => extractFastq(raw), limits);
  });
  return Stream.fromEffectRepeat(Effect.acquireUseRelease(acquire, extract, freeBatch));
}

const openFastqBatches = Effect.fnUntraced(function* (
  wasm: WasmModule,
  bytes: Uint8Array,
  limits: BatchLimits
) {
  const method = "readFastqBatchesFromBytes";
  const budget = yield* Transport.readLimits(method, limits);
  yield* Transport.inputBytes(method, bytes);
  const acquire = Transport.callBinding(method, () => new wasm.WasmFastqReader(bytes), isOwner);
  const reader = yield* Effect.acquireRelease(acquire, freeReader);
  return pullFastqBatches(reader, budget);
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

const freeWriter = (writer: Wasm.WasmFastqWriter) => Effect.sync(() => writer.free());

const encodeFastqBatches = Effect.fn("Wasm.encodeFastqBatches")(function* <E, R>(
  wasm: WasmModule,
  batches: Stream.Stream<FastqBatch, E, R>,
  options: FastqWriteOptions
) {
  const method = "encodeFastqBatches";
  const { compress } = yield* Transport.writeOptions(method, options);
  const acquire = Transport.callBinding(method, () => new wasm.WasmFastqWriter(compress), isOwner);
  const consume = Effect.fnUntraced(function* (writer: Wasm.WasmFastqWriter) {
    yield* Transport.writeBatches(batches, (batch) => sendFastqBatch(writer, batch));
    const reply = yield* Transport.callBinding("finish", () => writer.finish());
    return yield* decodeEncodedBytesReply("finish", reply);
  });
  return yield* Effect.acquireUseRelease(acquire, consume, freeWriter);
});

function unavailable(method: string) {
  return new BackendUnavailableError({
    method,
    message: `wasm backend does not support ${method}`,
  });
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
        catch: (e) =>
          new BackendUnavailableError({
            method: "grepBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    findPatternBatch: (sequences, offsets, pattern, options) =>
      Effect.try({
        try: () => {
          const r = wasm.find_pattern_batch(
            sequences,
            offsets,
            pattern,
            options.maxEdits,
            options.caseInsensitive
          );
          const result: PatternSearchResult = {
            starts: r.starts,
            ends: r.ends,
            costs: r.costs,
            matchOffsets: r.match_offsets,
          };
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "findPatternBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    transformBatch: (sequences, offsets, op) => transformBatch(wasm, sequences, offsets, op),
    readFastqBatches: () => Stream.fail(unavailable("readFastqBatches")),
    readFastqBatchesFromBytes: (bytes, limits) =>
      Stream.unwrap(openFastqBatches(wasm, bytes, limits)),
    writeFastqBatches: () => Effect.fail(unavailable("writeFastqBatches")),
    encodeFastqBatches: (batches, options) => encodeFastqBatches(wasm, batches, options),
    removeGapsBatch: (sequences, offsets, gapChars) =>
      Effect.try({
        try: () => {
          const r = wasm.remove_gaps_batch(sequences, offsets, gapChars);
          const result: TransformResult = { data: r.data, offsets: r.offsets };
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "removeGapsBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    replaceAmbiguousBatch: (sequences, offsets, replacement) =>
      Effect.try({
        try: () => {
          const r = wasm.replace_ambiguous_batch(sequences, offsets, replacement);
          const result: TransformResult = { data: r.data, offsets: r.offsets };
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "replaceAmbiguousBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    replaceInvalidBatch: (sequences, offsets, mode, replacement) =>
      Effect.try({
        try: () => {
          const r = wasm.replace_invalid_batch(sequences, offsets, mode as string, replacement);
          const result: TransformResult = { data: r.data, offsets: r.offsets };
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "replaceInvalidBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    classifyBatch: (sequences, offsets) =>
      Effect.try({
        try: () => {
          const r = wasm.classify_batch(sequences, offsets);
          const result: ClassifyResult = { counts: r.counts };
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "classifyBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    checkValidBatch: (sequences, offsets, mode) =>
      Effect.try({
        try: () => wasm.check_valid_batch(sequences, offsets, mode as string),
        catch: (e) =>
          new BackendUnavailableError({
            method: "checkValidBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    qualityAvgBatch: (quality, offsets, asciiOffset) =>
      Effect.try({
        try: () => wasm.quality_avg_batch(quality, offsets, asciiOffset),
        catch: (e) =>
          new BackendUnavailableError({
            method: "qualityAvgBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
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
        catch: (e) =>
          new BackendUnavailableError({
            method: "qualityTrimBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    qualityBinBatch: (quality, offsets, boundaries, representatives) =>
      Effect.try({
        try: () => {
          const r = wasm.quality_bin_batch(quality, offsets, boundaries, representatives);
          const result: TransformResult = { data: r.data, offsets: r.offsets };
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "qualityBinBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    sequenceMetricsBatch: (sequences, seqOffsets, quality, qualOffsets, metricFlags, asciiOffset) =>
      Effect.try({
        try: () => {
          const r = wasm.sequence_metrics_batch(
            sequences,
            seqOffsets,
            quality,
            qualOffsets,
            metricFlags,
            asciiOffset
          );
          const result: SequenceMetricsResult = {};
          if (r.lengths) result.lengths = r.lengths;
          if (r.gc) result.gc = r.gc;
          if (r.at) result.at = r.at;
          if (r.gc_skew) result.gcSkew = r.gc_skew;
          if (r.at_skew) result.atSkew = r.at_skew;
          if (r.entropy) result.entropy = r.entropy;
          if (r.alphabet_mask) result.alphabetMask = r.alphabet_mask;
          if (r.avg_qual) result.avgQual = r.avg_qual;
          if (r.min_qual) result.minQual = r.min_qual;
          if (r.max_qual) result.maxQual = r.max_qual;
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "sequenceMetricsBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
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
        try: () => {
          const r = wasm.translate_batch(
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
          );
          const result: TransformResult = { data: r.data, offsets: r.offsets };
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "translateBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    hashBatch: (sequences, offsets, caseInsensitive) =>
      Effect.try({
        try: () => wasm.hash_batch(sequences, offsets, caseInsensitive),
        catch: (e) =>
          new BackendUnavailableError({
            method: "hashBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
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
        try: () => {
          const r = wasm.merge_paired_reads_batch(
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
          );
          const result: PairedReadMergeResult = {
            status: r.status,
            sequenceData: r.sequence_data,
            sequenceOffsets: r.sequence_offsets,
            qualityData: r.quality_data,
            qualityOffsets: r.quality_offsets,
          };
          r.free();
          return result;
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "mergePairedReadsBatch",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    createAlignmentReaderFromPath: (_path) =>
      Effect.fail(
        new BackendUnavailableError({
          method: "createAlignmentReaderFromPath",
          message: "wasm backend does not support file-based alignment reading",
        })
      ),
    createAlignmentReaderFromBytes: (bytes) =>
      Effect.try({
        try: (): AlignmentReaderHandle => {
          const reader = new wasm.WasmAlignmentReader(bytes);
          return {
            async readBatch(maxRecords: number) {
              const batch = reader.read_batch(maxRecords);
              if (batch === undefined) return null;
              const result = {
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
              batch.free();
              return result;
            },
            async headerText() {
              return reader.header_text();
            },
            async referenceSequences() {
              const wasmInfos = reader.reference_sequences();
              return wasmInfos.map((r: { name: string; length: number; free(): void }) => {
                const info = { name: r.name, length: r.length };
                r.free();
                return info;
              });
            },
            close() {
              reader.free();
            },
          };
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "createAlignmentReaderFromBytes",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    createFastqReaderFromPath: (_path) =>
      Effect.fail(
        new BackendUnavailableError({
          method: "createFastqReaderFromPath",
          message: "wasm backend does not support file-based FASTQ reading",
        })
      ),
    createFastqReaderFromBytes: (bytes) =>
      Effect.try({
        try: (): FastqReaderHandle => {
          const reader = new wasm.WasmFastqReader(bytes);
          return {
            async readBatch(maxRecords: number) {
              const batch = reader.read_batch(maxRecords, Number.MAX_SAFE_INTEGER);
              if (batch === undefined) return null;
              try {
                return extractFastq(batch);
              } finally {
                batch.free();
              }
            },
            close() {
              reader.free();
            },
          };
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "createFastqReaderFromBytes",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    createFastaReaderFromPath: (_path) =>
      Effect.fail(
        new BackendUnavailableError({
          method: "createFastaReaderFromPath",
          message: "wasm backend does not support file-based FASTA reading",
        })
      ),
    createFastaReaderFromBytes: (bytes) =>
      Effect.try({
        try: (): FastaReaderHandle => {
          const reader = new wasm.WasmFastaReader(bytes);
          return {
            async readBatch(maxRecords: number) {
              const batch = reader.read_batch(maxRecords);
              if (batch === undefined) return null;
              const result = {
                count: batch.count,
                nameData: batch.name_data,
                nameOffsets: batch.name_offsets,
                descriptionData: batch.description_data,
                descriptionOffsets: batch.description_offsets,
                sequenceData: batch.sequence_data,
                sequenceOffsets: batch.sequence_offsets,
              };
              batch.free();
              return result;
            },
            close() {
              reader.free();
            },
          };
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "createFastaReaderFromBytes",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    createFastqWriter: (_path, compress) =>
      Effect.try({
        try: (): FastqWriterHandle => {
          const writer = new wasm.WasmFastqWriter(compress);
          return {
            async writeBatch(batch: FastqBatch) {
              sendFastqBatch(writer, batch);
            },
            async finish() {
              try {
                return writer.finish() ?? null;
              } finally {
                writer.free();
              }
            },
          };
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "createFastqWriter",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    createFastaWriter: (_path, compress, lineWidth) =>
      Effect.try({
        try: (): FastaWriterHandle => {
          const writer = new wasm.WasmFastaWriter(compress, lineWidth);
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
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "createFastaWriter",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    createPairedSequenceSorter: (options) =>
      Effect.try({
        try: () => {
          if (
            options.mode === "external" ||
            options.memoryBudget !== undefined ||
            options.tempDir !== undefined ||
            options.spillCompression !== undefined
          )
            throw new Error(
              "the WASM sorter only supports memory sorting without external spill settings"
            );
          let sorter: Wasm.WasmPairedSequenceSorter | undefined = new wasm.WasmPairedSequenceSorter(
            options.order === "desc"
          );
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
              const a = b.take_r1(),
                c = b.take_r2();
              try {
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
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "createPairedSequenceSorter",
            message: e instanceof Error ? e.message : String(e),
          }),
      }),
    createFastqSequenceSorter: (options) =>
      Effect.try({
        try: (): FastqSequenceSorterHandle => {
          if (
            options.mode === "external" ||
            options.tempDir !== undefined ||
            options.memoryBudget !== undefined ||
            options.spillCompression !== undefined ||
            options.codec !== undefined
          ) {
            throw new Error(
              "the WASM sorter only supports memory sorting without external spill settings"
            );
          }
          let sorter: Wasm.WasmFastqSequenceSorter | undefined = new wasm.WasmFastqSequenceSorter(
            options.format === "fasta",
            options.order === "desc",
            options.dedup,
            options.by ?? "sequence",
            options.qualityEncoding ?? "phred33"
          );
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
        },
        catch: (e) =>
          new BackendUnavailableError({
            method: "createFastqSequenceSorter",
            message: e instanceof Error ? e.message : String(e),
          }),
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
