/**
 * Typed paired-read streams.
 *
 * This module converts scalar sequence streams into checked streams of read
 * pairs. Complete pairing follows PairOptions; dual-input keep pairing also
 * emits unpaired reads in their original mate slots.
 */

import { MemoryError, PairSyncError } from "@genotype-ts/core/errors";
import { defaultExtractPairId } from "@genotype-ts/core/formats/fastq/paired";
import type { AbstractSequence, FastqSequence, QualityEncoding } from "@genotype-ts/core/types";
import { Effect, Predicate } from "effect";
import {
  BackendService,
  backendRuntime,
  createPairedSequenceSorter,
} from "@genotype-ts/core/backend/service";
import {
  type FastqBatch,
  type PairBatch,
  type PairSortOptions,
  type PairedSequenceSorterHandle,
  spillCompressions,
} from "@genotype-ts/core/backend/types";
import { GenotypeString, genotypeStringInternal } from "../internal/genotype-string";

import type { PairOptions } from "./pair";

export interface ReadPair<T extends AbstractSequence> {
  readonly id: string;
  readonly r1: T;
  readonly r2: T;
}

export type PairWithOrphan<T extends AbstractSequence> =
  | ReadPair<T>
  | { readonly id: string; readonly r1: T; readonly r2: undefined }
  | { readonly id: string; readonly r1: undefined; readonly r2: T };

export type KeepPairOptions = Omit<PairOptions, "onUnpaired"> & { readonly onUnpaired: "keep" };

export type PairStreamMode<T extends AbstractSequence> =
  | {
      readonly mode: "dual";
      readonly source1: AsyncIterable<T>;
      readonly source2: AsyncIterable<T>;
    }
  | { readonly mode: "single"; readonly source: AsyncIterable<T> };

interface NormalizedPairOptions {
  readonly extractPairId: (id: string) => string;
  readonly maxBufferSize: number;
  readonly onUnpaired: "warn" | "skip" | "error";
}

export class PairStreamProcessor {
  async *process<T extends AbstractSequence>(
    config: PairStreamMode<T>,
    options: PairOptions = {}
  ): AsyncIterable<ReadPair<T>> {
    const settings = normalizePairOptions(options);

    switch (config.mode) {
      case "dual":
        yield* pairDualStream(config.source1, config.source2, settings);
        break;
      case "single":
        yield* pairSingleStream(config.source, settings);
        break;
    }
  }

  processKeep<T extends AbstractSequence>(
    source1: AsyncIterable<T>,
    source2: AsyncIterable<T>,
    options: KeepPairOptions
  ): AsyncIterable<PairWithOrphan<T>> {
    return pairDualKeep(source1, source2, normalizePairOptions(options));
  }
}

function normalizePairOptions(options: PairOptions | KeepPairOptions): NormalizedPairOptions {
  const maxBufferSize = options.maxBufferSize ?? 100000;
  if (maxBufferSize <= 0) {
    throw new MemoryError(`Invalid maxBufferSize: ${maxBufferSize}. Must be greater than 0.`);
  }

  return {
    extractPairId: options.extractPairId ?? defaultExtractPairId,
    maxBufferSize,
    onUnpaired: options.onUnpaired === "keep" ? "skip" : (options.onUnpaired ?? "warn"),
  };
}

function pairDualStream<T extends AbstractSequence>(
  source1: AsyncIterable<T>,
  source2: AsyncIterable<T>,
  options: NormalizedPairOptions
): AsyncIterable<ReadPair<T>> {
  return pairDual(source1, source2, options, false);
}

function pairDualKeep<T extends AbstractSequence>(
  source1: AsyncIterable<T>,
  source2: AsyncIterable<T>,
  options: NormalizedPairOptions
): AsyncIterable<PairWithOrphan<T>> {
  return pairDual(source1, source2, options, true);
}

function pairDual<T extends AbstractSequence>(
  source1: AsyncIterable<T>,
  source2: AsyncIterable<T>,
  options: NormalizedPairOptions,
  keep: false
): AsyncIterable<ReadPair<T>>;
function pairDual<T extends AbstractSequence>(
  source1: AsyncIterable<T>,
  source2: AsyncIterable<T>,
  options: NormalizedPairOptions,
  keep: true
): AsyncIterable<PairWithOrphan<T>>;
async function* pairDual<T extends AbstractSequence>(
  source1: AsyncIterable<T>,
  source2: AsyncIterable<T>,
  options: NormalizedPairOptions,
  keep: boolean
): AsyncIterable<PairWithOrphan<T>> {
  const buffer1 = new Map<string, T>();
  const buffer2 = new Map<string, T>();
  let warned = false;
  const iter1 = source1[Symbol.asyncIterator]();
  let iter2: AsyncIterator<T> | undefined;

  let completed = false;
  try {
    iter2 = source2[Symbol.asyncIterator]();
    while (true) {
      const [next1, next2] = await Promise.all([iter1.next(), iter2.next()]);
      if (next1.done === true && next2.done === true) break;

      if (next1.done !== true) {
        const r1 = next1.value;
        const id = options.extractPairId(r1.id);
        const r2 = buffer2.get(id);
        if (r2 !== undefined) {
          buffer2.delete(id);
          yield makePair(id, r1, r2, options.extractPairId);
        } else {
          if (keep && buffer1.has(id))
            throw new PairSyncError(`Duplicate R1 pair ID: ${id}`, -1, "r1");
          buffer1.set(id, r1);
          warned = checkBufferSize(buffer1, buffer2, options.maxBufferSize, warned);
        }
      }

      if (next2.done !== true) {
        const r2 = next2.value;
        const id = options.extractPairId(r2.id);
        const r1 = buffer1.get(id);
        if (r1 !== undefined) {
          buffer1.delete(id);
          yield makePair(id, r1, r2, options.extractPairId);
        } else {
          if (keep && buffer2.has(id))
            throw new PairSyncError(`Duplicate R2 pair ID: ${id}`, -1, "r2");
          buffer2.set(id, r2);
          warned = checkBufferSize(buffer1, buffer2, options.maxBufferSize, warned);
        }
      }
    }

    for (const [id, r1] of buffer1) {
      const r2 = buffer2.get(id);
      if (r2 !== undefined) {
        buffer2.delete(id);
        yield makePair(id, r1, r2, options.extractPairId);
      } else if (keep) {
        yield { id, r1, r2: undefined };
      } else {
        handleUnpaired(r1, options.onUnpaired);
      }
    }

    for (const [id, r2] of buffer2) {
      if (keep) yield { id, r1: undefined, r2 };
      else handleUnpaired(r2, options.onUnpaired);
    }
    completed = true;
  } finally {
    if (keep && !completed) {
      // Cleanup failures must not replace a source or consumer failure.
      await Promise.allSettled([
        Promise.resolve().then(() => iter1.return?.()),
        Promise.resolve().then(() => iter2?.return?.()),
      ]);
    }
  }
}

async function* pairSingleStream<T extends AbstractSequence>(
  source: AsyncIterable<T>,
  options: NormalizedPairOptions
): AsyncIterable<ReadPair<T>> {
  const buffer1 = new Map<string, T>();
  const buffer2 = new Map<string, T>();
  let warned = false;

  for await (const read of source) {
    const id = options.extractPairId(read.id);
    const readType = readTypeFor(read.id, id, buffer1, buffer2);

    if (readType === "r1") {
      const r2 = buffer2.get(id);
      if (r2 !== undefined) {
        buffer2.delete(id);
        yield makePair(id, read, r2, options.extractPairId);
      } else {
        buffer1.set(id, read);
        warned = checkBufferSize(buffer1, buffer2, options.maxBufferSize, warned);
      }
    } else {
      const r1 = buffer1.get(id);
      if (r1 !== undefined) {
        buffer1.delete(id);
        yield makePair(id, r1, read, options.extractPairId);
      } else {
        buffer2.set(id, read);
        warned = checkBufferSize(buffer1, buffer2, options.maxBufferSize, warned);
      }
    }
  }

  for (const [id, r1] of buffer1) {
    const r2 = buffer2.get(id);
    if (r2 !== undefined) {
      buffer2.delete(id);
      yield makePair(id, r1, r2, options.extractPairId);
    } else {
      handleUnpaired(r1, options.onUnpaired);
    }
  }

  for (const [, r2] of buffer2) {
    handleUnpaired(r2, options.onUnpaired);
  }
}

function makePair<T extends AbstractSequence>(
  id: string,
  r1: T,
  r2: T,
  extractPairId: (id: string) => string
): ReadPair<T> {
  const r2Id = extractPairId(r2.id);
  if (id !== r2Id) {
    throw new PairSyncError(
      `Read pair IDs do not match after normalization: ${id} vs ${r2Id}`,
      -1,
      "both"
    );
  }
  return { id, r1, r2 };
}

function readTypeFor<T extends AbstractSequence>(
  rawId: string,
  normalizedId: string,
  r1Buffer: Map<string, T>,
  r2Buffer: Map<string, T>
): "r1" | "r2" {
  if (/[/._](?:[Rr]?1)$/.test(rawId)) return "r1";
  if (/[/._](?:[Rr]?2)$/.test(rawId)) return "r2";
  if (r1Buffer.has(normalizedId)) return "r2";
  if (r2Buffer.has(normalizedId)) return "r1";
  return "r1";
}

function checkBufferSize<T extends AbstractSequence>(
  buffer1: Map<string, T>,
  buffer2: Map<string, T>,
  maxBufferSize: number,
  warned: boolean
): boolean {
  const total = buffer1.size + buffer2.size;
  if (total > maxBufferSize) {
    throw new MemoryError(
      `Pair buffer exceeded maximum size of ${maxBufferSize} reads`,
      "Increase maxBufferSize or pre-sort reads by normalized pair ID."
    );
  }
  if (total > maxBufferSize * 0.8 && !warned) {
    console.warn(
      `⚠️  Pair buffer at ${total}/${maxBufferSize} reads (${Math.round((total / maxBufferSize) * 100)}%)`
    );
    return true;
  }
  return warned;
}

function handleUnpaired<T extends AbstractSequence>(
  read: T,
  policy: "warn" | "skip" | "error"
): void {
  switch (policy) {
    case "warn":
      console.warn(`⚠️  Unpaired read: ${read.id}`);
      break;
    case "skip":
      break;
    case "error":
      throw PairSyncError.forUnpairedRead(read.id);
  }
}

const utf8 = new TextEncoder();
const decoder = new TextDecoder();
const empty = new Uint8Array();
type Fields = readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
type PackedRow = {
  id: Uint8Array;
  r1: Fields | undefined;
  r2: Fields | undefined;
  d1: boolean;
  d2: boolean;
  e1: number;
  e2: number;
};
function encodeRead(read: FastqSequence | undefined): Fields | undefined {
  if (read === undefined) return undefined;
  if (read.format !== "fastq") throw new TypeError("paired sorting requires FASTQ reads");
  return [
    utf8.encode(read.id),
    read.description === undefined ? empty : utf8.encode(read.description),
    genotypeStringInternal.mutableBytes(read.sequence),
    genotypeStringInternal.mutableBytes(read.quality),
  ];
}
function encoding(read: FastqSequence | undefined): number {
  if (read === undefined) return 0;
  switch (read.qualityEncoding) {
    case "phred33":
      return 0;
    case "phred64":
      return 1;
    case "solexa":
      return 2;
    default:
      throw new TypeError("invalid FASTQ quality encoding");
  }
}
function pack(rows: PackedRow[]): PairBatch {
  const column = (values: readonly Uint8Array[]) => {
    const offsets = new Uint32Array(values.length + 1);
    let total = 0;
    for (let i = 0; i < values.length; i++) {
      total += values[i]!.length;
      if (total > 0xffffffff) throw new RangeError("paired FASTQ column exceeds u32 offsets");
      offsets[i + 1] = total;
    }
    const data = new Uint8Array(total);
    let at = 0;
    for (const value of values) {
      data.set(value, at);
      at += value.length;
    }
    return { data, offsets };
  };
  const ids = column(rows.map((r) => r.id));
  const mate = (side: "r1" | "r2"): FastqBatch => {
    const cols = [0, 1, 2, 3].map((i) => column(rows.map((r) => r[side]?.[i] ?? empty)));
    return {
      count: rows.length,
      nameData: cols[0]!.data,
      nameOffsets: cols[0]!.offsets,
      descriptionData: cols[1]!.data,
      descriptionOffsets: cols[1]!.offsets,
      sequenceData: cols[2]!.data,
      sequenceOffsets: cols[2]!.offsets,
      qualityData: cols[3]!.data,
      qualityOffsets: cols[3]!.offsets,
    };
  };
  return {
    pairIdData: ids.data,
    pairIdOffsets: ids.offsets,
    r1Present: Uint8Array.from(rows, (r) => Number(r.r1 !== undefined)),
    r2Present: Uint8Array.from(rows, (r) => Number(r.r2 !== undefined)),
    r1DescriptionPresent: Uint8Array.from(rows, (r) => Number(r.d1)),
    r2DescriptionPresent: Uint8Array.from(rows, (r) => Number(r.d2)),
    r1Encoding: Uint8Array.from(rows, (r) => r.e1),
    r2Encoding: Uint8Array.from(rows, (r) => r.e2),
    r1: mate("r1"),
    r2: mate("r2"),
  };
}
function unpack(batch: PairBatch): PairWithOrphan<FastqSequence>[] {
  const field = (data: Uint8Array, offsets: Uint32Array, i: number) =>
    data.subarray(offsets[i], offsets[i + 1]);
  const read = (
    mate: FastqBatch,
    descriptions: Uint8Array,
    encodings: Uint8Array,
    i: number
  ): FastqSequence => {
    const names: QualityEncoding[] = ["phred33", "phred64", "solexa"];
    const qualityEncoding = names[encodings[i]!];
    if (Predicate.isUndefined(qualityEncoding)) throw new Error("invalid paired FASTQ encoding");
    const sequence = GenotypeString.fromBytes(field(mate.sequenceData, mate.sequenceOffsets, i));
    const description =
      descriptions[i] === 1
        ? { description: decoder.decode(field(mate.descriptionData, mate.descriptionOffsets, i)) }
        : {};
    return {
      format: "fastq",
      id: decoder.decode(field(mate.nameData, mate.nameOffsets, i)),
      ...description,
      sequence,
      length: sequence.length,
      quality: GenotypeString.fromBytes(field(mate.qualityData, mate.qualityOffsets, i)),
      qualityEncoding,
    };
  };
  const result: PairWithOrphan<FastqSequence>[] = [];
  for (let i = 0; i < batch.r1.count; i++) {
    const id = decoder.decode(field(batch.pairIdData, batch.pairIdOffsets, i));
    const r1 =
      batch.r1Present[i] === 1
        ? read(batch.r1, batch.r1DescriptionPresent, batch.r1Encoding, i)
        : undefined;
    const r2 =
      batch.r2Present[i] === 1
        ? read(batch.r2, batch.r2DescriptionPresent, batch.r2Encoding, i)
        : undefined;
    if (r1 !== undefined && r2 !== undefined) result.push({ id, r1, r2 });
    else if (r1 !== undefined) result.push({ id, r1, r2: undefined });
    else if (r2 !== undefined) result.push({ id, r1: undefined, r2 });
    else throw new Error("paired sorter returned an empty row");
  }
  return result;
}
export async function* sortPairs(
  source: AsyncIterable<PairWithOrphan<FastqSequence>>,
  options: PairSortOptions = {}
): AsyncGenerator<PairWithOrphan<FastqSequence>> {
  if (options.mode !== undefined && options.mode !== "memory" && options.mode !== "external")
    throw new TypeError("invalid paired sort mode");
  const { spillCompression } = options;
  if (spillCompression !== undefined && !spillCompressions.includes(spillCompression))
    throw new TypeError("invalid paired sort spillCompression");
  const spillSettings =
    options.memoryBudget !== undefined ||
    options.tempDir !== undefined ||
    spillCompression !== undefined;
  if (options.mode === "memory" && spillSettings)
    throw new TypeError("memory sorting does not accept spill settings");
  const kind = await backendRuntime.runPromise(
    BackendService.use((service) => Effect.succeed(service.kind))
  );
  if (kind === "wasm" && (options.mode === "external" || spillSettings))
    throw new TypeError("WASM paired sorting does not support external mode or spill settings");
  if (options.order !== undefined && options.order !== "asc" && options.order !== "desc")
    throw new TypeError("invalid paired sort order");
  if (
    options.memoryBudget !== undefined &&
    (!Number.isSafeInteger(options.memoryBudget) ||
      options.memoryBudget < 1 ||
      options.memoryBudget > 0xffffffff)
  )
    throw new RangeError("invalid paired sort memory budget");
  let sorter: PairedSequenceSorterHandle | undefined;
  let failed = false;
  let rows: PackedRow[] = [];
  let bytes = 36;
  const push = async () => {
    if (rows.length === 0) return;
    sorter ??= await createPairedSequenceSorter(options);
    await sorter.pushBatch(pack(rows));
    rows = [];
    bytes = 36;
  };
  try {
    for await (const pair of source) {
      const r1 = encodeRead(pair.r1),
        r2 = encodeRead(pair.r2);
      if (!r1 && !r2) throw new TypeError("empty pair");
      const id = utf8.encode(pair.id);
      const size =
        42 +
        id.length +
        (r1?.reduce((n, f) => n + f.length, 0) ?? 0) +
        (r2?.reduce((n, f) => n + f.length, 0) ?? 0);
      if (rows.length && bytes + size > 4 * 1024 * 1024) await push();
      rows.push({
        id,
        r1,
        r2,
        d1: pair.r1?.description !== undefined,
        d2: pair.r2?.description !== undefined,
        e1: encoding(pair.r1),
        e2: encoding(pair.r2),
      });
      bytes += size;
      if (rows.length === 8192 || bytes >= 4 * 1024 * 1024) await push();
    }
    await push();
    if (!sorter) return;
    await sorter.finishInput();
    for (;;) {
      const batch = await sorter.readBatch(8192);
      if (batch === null) break;
      yield* unpack(batch);
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await sorter?.close().catch((error: unknown) => {
      if (!failed) throw error;
    });
  }
}
export async function* completePairs(
  source: AsyncIterable<PairWithOrphan<FastqSequence>>
): AsyncGenerator<ReadPair<FastqSequence>> {
  for await (const pair of source) {
    if (pair.r1 === undefined || pair.r2 === undefined)
      throw new Error("complete paired sorter returned an orphan");
    yield { id: pair.id, r1: pair.r1, r2: pair.r2 };
  }
}
