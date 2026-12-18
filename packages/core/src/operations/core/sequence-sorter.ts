import { type } from "arktype";
import { Effect, Result } from "effect";
import {
  BackendService,
  BackendUnavailableError,
  backendRuntime,
  createFastqSequenceSorter,
} from "@genotype-ts/core/backend/service";
import {
  type FastqSequenceSorterHandle,
  type FastqSequenceSortOptions,
  type SpillCompression,
  spillCompressions,
} from "@genotype-ts/core/backend/types";
import {
  packFastqBatches,
  unpackFastaSortBatch,
  unpackFastqBatch,
} from "@genotype-ts/core/formats/fastq/batch";
import { ValidationError } from "@genotype-ts/core/errors";
import { genotypeStringInternal } from "../../internal/genotype-string";
import type {
  AbstractSequence,
  FastaSequence,
  FastqSequence,
  QualityEncoding,
} from "@genotype-ts/core/types";
import { calculateAverageQuality } from "./quality";

const NATIVE_SORT_INPUT_BYTES = 4 * 1024 * 1024;
const NATIVE_SORT_INPUT_RECORDS = 8192;
const NATIVE_SORT_OUTPUT_RECORDS = 8192;

/** Order of single FASTA or FASTQ records. */
export type SortBy = NonNullable<FastqSequenceSortOptions["by"]>;
export type SortOrder = "asc" | "desc";

/** Sorting by ID requires names to survive the merge of external runs. */
export type SortOptions = CommonSortOptions &
  (
    | {
        /** Defaults to raw sequence bytes, then raw quality bytes. */
        by?: Exclude<SortBy, "id">;
      }
    | { by: "id"; codec?: { name?: "raw" | "split" } }
  );

interface CommonSortOptions {
  /** Defaults to ascending. Ties do not promise input order. */
  order?: SortOrder;
  /** External-sort run directory. The default is the system temporary directory. */
  tempDir?: string;
  /** Modeled active spill window in bytes, not a process memory cap. Defaults to 1 GiB. */
  memoryBudget?: number;
  /** Lossless compression for temporary runs. Defaults to Zstandard on native. */
  spillCompression?: SpillCompression;
  /** Defaults to external on native and to memory on WASM. */
  mode?: "memory" | "external";
  /**
   * Field encodings for external runs. Unspecified fields stay raw. Quality is FASTQ-only.
   * Two-bit encoding and quality binning can reorder records with the same packed
   * prefix. Changing the memory budget can then change which records survive
   * adjacent deduplication. For byte-exact sequence ordering, use `by: "sequence"`
   * with raw fields.
   */
  codec?: NonNullable<FastqSequenceSortOptions["codec"]>;
  /** Keep the first record in each adjacent group matching on the decoded fields. */
  dedup?: "none" | "id" | "sequence" | "sequence-quality";
  /** Operation-wide FASTQ encoding. Defaults to Phred+33. */
  qualityEncoding?: QualityEncoding;
}

interface NormalizedSortOptions {
  by: SortBy | undefined;
  order: SortOrder | undefined;
  tempDir?: string | undefined;
  memoryBudget?: number | undefined;
  spillCompression?: SpillCompression | undefined;
  mode?: SortOptions["mode"];
  codec?: SortOptions["codec"] | undefined;
  dedup?: SortOptions["dedup"];
  qualityEncoding: QualityEncoding | undefined;
}

const SortOptionsSchema = type({
  "+": "reject",
  "by?":
    "'length' | 'gc' | 'quality' | 'id' | 'sequence' | 'sequence-illumina' | 'sequence-paired-end' | 'sequence-long-read'",
  "order?": "'asc' | 'desc'",
  "tempDir?": "string",
  "memoryBudget?": "number",
  "spillCompression?": type.enumerated(...spillCompressions),
  "dedup?": "'none' | 'id' | 'sequence' | 'sequence-quality'",
  "mode?": "'memory' | 'external'",
  "codec?": {
    "+": "reject",
    "sequence?": "'raw' | 'two-bit-exact' | 'two-bit-lossy-n'",
    "quality?": "'raw' | 'binned'",
    "name?": "'raw' | 'split' | 'omitted'",
  },
  "qualityEncoding?": "'phred33' | 'phred64' | 'solexa'",
});

type TopBy = Exclude<SortBy, `sequence-${string}`>;
type TopKey = number | readonly [Uint8Array, Uint8Array?];

const utf8 = new TextEncoder();
const noQuality = new Uint8Array(0);

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const difference = a[i]! - b[i]!;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function compareTopKeys(a: TopKey, b: TopKey): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "number" || typeof b === "number") throw new TypeError("mismatched sort keys");
  return compareBytes(a[0], b[0]) || (a[1] && b[1] ? compareBytes(a[1], b[1]) : 0);
}

/** Named sorting and bounded top-N selection for sequences. */
export class SequenceSorter {
  private readonly options: NormalizedSortOptions;

  constructor(options: SortOptions = {}) {
    if (typeof options === "object" && options !== null && "unique" in options) {
      throw new ValidationError("sort no longer accepts unique; use adjacent dedup instead");
    }
    if (typeof options?.by === "function") {
      throw new ValidationError("use seqops(source).sortWith(compare) for a JavaScript comparator");
    }
    const validated = SortOptionsSchema(options);
    if (validated instanceof type.errors) {
      throw new ValidationError(`Invalid sort configuration: ${validated.summary}`);
    }
    this.options = {
      by: options.by,
      order: options.order,
      tempDir: options.tempDir,
      memoryBudget: options.memoryBudget,
      spillCompression: options.spillCompression,
      mode: options.mode,
      codec: options.codec,
      dedup: options.dedup,
      qualityEncoding: options.qualityEncoding,
    };
  }

  /** Yield sorted records. The operation consumes input before yielding output. */
  sort(sequences: AsyncIterable<AbstractSequence>): AsyncGenerator<AbstractSequence> {
    return this.sortByField(sequences, this.options.mode);
  }

  /** Collect the named sort in memory; does not spill. */
  async sortInMemory(sequences: AsyncIterable<AbstractSequence>): Promise<AbstractSequence[]> {
    if (this.options.mode === "external") throw new Error("sortInMemory cannot use external mode");
    const rows: AbstractSequence[] = [];
    for await (const row of this.sortByField(sequences, "memory")) rows.push(row);
    return rows;
  }

  /** Keep only N records in the configured direction, deriving each key once. */
  async *getTopN(
    sequences: AsyncIterable<AbstractSequence>,
    n: number
  ): AsyncGenerator<AbstractSequence> {
    if (
      this.options.dedup ||
      this.options.mode ||
      this.options.memoryBudget !== undefined ||
      this.options.tempDir !== undefined ||
      this.options.spillCompression !== undefined ||
      this.options.codec
    ) {
      throw new Error("top-N does not accept full-sort options");
    }
    if (!Number.isSafeInteger(n) || n < 0)
      throw new RangeError("top-N requires a nonnegative integer");
    if (n === 0) return;
    const by = this.options.by ?? "length";
    if (by === "sequence-illumina" || by === "sequence-paired-end" || by === "sequence-long-read") {
      throw new Error("packed orders are available only for full sorting");
    }
    type Entry = { row: AbstractSequence; key: TopKey };
    const direction = (this.options.order ?? defaultOrderFor(by)) === "asc" ? -1 : 1;
    const heap = new MinHeap<Entry>(n, (a, b) => direction * compareTopKeys(a.key, b.key));
    for await (const row of sequences) heap.add({ row, key: this.topKey(row, by) });
    for (const { row } of heap.getSorted()) yield row;
  }

  private topKey(row: AbstractSequence, by: TopBy): TopKey {
    const sequence = () => genotypeStringInternal.mutableBytes(row.sequence);
    const quality = () =>
      isFastxSequence(row) && row.format === "fastq"
        ? genotypeStringInternal.mutableBytes(row.quality)
        : noQuality;
    switch (by) {
      case "length":
        return row.sequence.length;
      case "id":
        return [utf8.encode(row.id)];
      case "sequence":
        return [sequence(), quality()];
      case "quality":
        if (!isFastxSequence(row) || row.format !== "fastq")
          throw new Error("mean-quality sorting requires FASTQ input");
        return calculateAverageQuality(row.quality, this.options.qualityEncoding ?? "phred33");
      case "gc": {
        const bases = sequence();
        let strong = 0;
        for (const base of bases) {
          const upper = base & 0xdf;
          if (upper === 0x47 || upper === 0x43 || upper === 0x53) strong++;
        }
        return bases.length === 0 ? 0 : strong / bases.length;
      }
    }
  }

  private async *sortByField(
    sequences: AsyncIterable<AbstractSequence>,
    mode: SortOptions["mode"]
  ): AsyncGenerator<FastaSequence | FastqSequence> {
    const {
      by = "sequence",
      order = "asc",
      codec,
      memoryBudget,
      tempDir,
      spillCompression,
      qualityEncoding,
      dedup,
    } = this.options;
    const encoding = qualityEncoding ?? "phred33";
    const spillSettings =
      codec !== undefined ||
      memoryBudget !== undefined ||
      tempDir !== undefined ||
      spillCompression !== undefined;
    if (
      memoryBudget !== undefined &&
      (!Number.isSafeInteger(memoryBudget) || memoryBudget < 1 || memoryBudget > 0xffffffff)
    ) {
      throw new ValidationError("memoryBudget must be an integer between 1 and 4294967295 bytes");
    }
    if (mode === "memory" && spillSettings) {
      throw new ValidationError("memory sorting does not accept external spill settings");
    }
    validateCodecs(by, codec, encoding);
    const backend = await backendRuntime.runPromise(
      BackendService.use((service) => Effect.succeed(service.kind))
    );
    if (backend === "none")
      throw new BackendUnavailableError({
        message: "named sorting requires a native or WASM backend",
      });
    if (backend === "wasm" && (mode === "external" || spillSettings)) {
      throw new ValidationError(
        "the WASM sorter only supports memory sorting without external spill settings"
      );
    }

    const inputFormat: { value?: "fasta" | "fastq" } = {};
    let sorter: FastqSequenceSorterHandle | undefined;
    let failed = false;
    try {
      const input = sortInput(sequences, encoding, inputFormat, (format) => {
        if (format !== "fasta") return;
        if (by === "quality")
          throw new ValidationError("mean-quality sorting requires FASTQ input");
        if (qualityEncoding !== undefined)
          throw new ValidationError("FASTA sorting does not accept a FASTQ quality encoding");
        if (codec?.quality !== undefined)
          throw new ValidationError("FASTA sorting does not accept a quality codec");
      });
      const batches = packFastqBatches(input, NATIVE_SORT_INPUT_BYTES, NATIVE_SORT_INPUT_RECORDS);
      for await (const batch of batches) {
        if (Result.isFailure(batch)) throw batch.failure;
        sorter ??= await createFastqSequenceSorter({
          order,
          memoryBudget,
          tempDir,
          spillCompression,
          dedup: dedup === "none" ? undefined : dedup,
          mode,
          format: inputFormat.value,
          by,
          qualityEncoding: inputFormat.value === "fastq" ? encoding : undefined,
          codec,
        });
        await sorter.pushBatch(batch.success);
      }

      if (sorter === undefined) return;
      await sorter.finishInput();

      for (;;) {
        const sortedBatch = await sorter.readBatch(NATIVE_SORT_OUTPUT_RECORDS);
        if (sortedBatch === null) break;
        yield* inputFormat.value === "fasta"
          ? unpackFastaSortBatch(sortedBatch)
          : unpackFastqBatch(sortedBatch, encoding);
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
}

function validateCodecs(by: SortBy, codec: SortOptions["codec"], encoding: QualityEncoding): void {
  if (by === "id" && codec?.name === "omitted") {
    throw new ValidationError("ID sorting requires a raw or split name codec");
  }
  const sequence = codec?.sequence ?? "raw";
  const quality = codec?.quality ?? "raw";
  if (by === "sequence" && (sequence !== "raw" || quality !== "raw")) {
    throw new ValidationError(
      "exact sequence sorting requires raw sequence and raw quality codecs"
    );
  }
  if (by === "gc" && sequence === "two-bit-lossy-n") {
    throw new ValidationError("two-bit lossy-N is incompatible with GC sorting");
  }
  if (by === "quality" && quality === "binned") {
    throw new ValidationError("mean-quality sorting requires a raw quality codec");
  }
  if (quality === "binned" && encoding !== "phred33") {
    throw new ValidationError("binned quality requires Phred+33");
  }
}

async function* sortInput(
  sequences: AsyncIterable<AbstractSequence>,
  qualityEncoding: QualityEncoding,
  format: { value?: "fasta" | "fastq" },
  validateFormat: (format: "fasta" | "fastq") => void
): AsyncGenerator<FastaSequence | FastqSequence> {
  for await (const sequence of sequences) {
    if (!isFastxSequence(sequence)) {
      throw new ValidationError("sequence sorting requires FASTA or FASTQ records");
    }
    if (format.value === undefined) {
      validateFormat(sequence.format);
      format.value = sequence.format;
    }
    if (sequence.format !== format.value) {
      throw new ValidationError(
        `sequence sorting requires one format; expected ${format.value}, got ${sequence.format}`
      );
    }
    if (sequence.format === "fastq" && sequence.qualityEncoding !== qualityEncoding) {
      throw new ValidationError(
        `FASTQ quality encoding ${sequence.qualityEncoding} does not match sorter encoding ${qualityEncoding}`
      );
    }
    yield sequence;
  }
}

function isFastxSequence(sequence: AbstractSequence): sequence is FastaSequence | FastqSequence {
  return "format" in sequence && (sequence.format === "fasta" || sequence.format === "fastq");
}

/**
 * Min heap for efficient top-N selection.
 *
 * @internal
 * @class MinHeap
 */
export async function sortSequences(
  sequences: AsyncIterable<AbstractSequence>,
  options?: SortOptions
): Promise<AbstractSequence[]> {
  const sorter = new SequenceSorter(options);
  const result: AbstractSequence[] = [];

  for await (const seq of sorter.sort(sequences)) {
    result.push(seq);
  }

  return result;
}

/**
 * Get top N sequences without creating a SequenceSorter instance.
 *
 * Convenience function for efficient top-N selection from large datasets.
 * Uses a min-heap for O(n*log(k)) performance.
 *
 * @param sequences - Async iterable of sequences to process
 * @param n - Number of top sequences to return
 * @param by - Sorting strategy (default: 'length')
 * @returns Promise resolving to array of top N sequences
 *
 * @example
 * ```typescript
 * // Get 10 highest GC content sequences
 * const topGC = await getTopSequences(sequences, 10, 'gc');
 * topGC.forEach(seq => {
 *   const gc = (seq.sequence.match(/[GC]/gi) || []).length / seq.sequence.length;
 *   console.log(`${seq.id}: ${(gc * 100).toFixed(1)}% GC`);
 * });
 * ```
 */
export async function getTopSequences(
  sequences: AsyncIterable<AbstractSequence>,
  n: number,
  by: TopBy = "length"
): Promise<AbstractSequence[]> {
  const sorter = new SequenceSorter({ by });
  const result: AbstractSequence[] = [];

  for await (const seq of sorter.getTopN(sequences, n)) {
    result.push(seq);
  }

  return result;
}

class MinHeap<T> {
  private heap: T[] = [];
  private readonly maxSize: number;

  constructor(
    maxSize: number,
    private readonly compareFn: (a: T, b: T) => number
  ) {
    this.maxSize = maxSize;
  }

  add(item: T): void {
    if (this.heap.length < this.maxSize) {
      this.heap.push(item);
      this.bubbleUp(this.heap.length - 1);
    } else {
      // Only add if better than worst item
      const worst = this.heap[0];
      if (worst !== undefined && this.compareFn(item, worst) > 0) {
        this.heap[0] = item;
        this.bubbleDown(0);
      }
    }
  }

  getSorted(): T[] {
    const result: T[] = [];
    const heapCopy = [...this.heap];

    while (this.heap.length > 0) {
      const item = this.extractMin();
      if (item !== undefined) {
        result.unshift(item); // Add to beginning for descending order
      }
    }

    this.heap = heapCopy; // Restore heap
    return result;
  }

  private extractMin(): T | undefined {
    if (this.heap.length === 0) return undefined;
    if (this.heap.length === 1) return this.heap.pop();

    const min = this.heap[0];
    const last = this.heap.pop();
    if (last !== undefined) {
      this.heap[0] = last;
      this.bubbleDown(0);
    }

    return min;
  }

  private bubbleUp(index: number): void {
    while (index > 0) {
      const parentIndex = Math.floor((index - 1) / 2);
      const current = this.heap[index];
      const parent = this.heap[parentIndex];

      if (current === undefined || parent === undefined) break;
      if (this.compareFn(current, parent) >= 0) break;

      this.heap[index] = parent;
      this.heap[parentIndex] = current;
      index = parentIndex;
    }
  }

  private bubbleDown(index: number): void {
    const length = this.heap.length;

    while (true) {
      const leftIndex = 2 * index + 1;
      const rightIndex = 2 * index + 2;
      let smallestIndex = index;

      const current = this.heap[smallestIndex];
      const left = this.heap[leftIndex];
      const right = this.heap[rightIndex];

      if (
        leftIndex < length &&
        left !== undefined &&
        current !== undefined &&
        this.compareFn(left, current) < 0
      ) {
        smallestIndex = leftIndex;
      }

      const smallest = this.heap[smallestIndex];
      if (
        rightIndex < length &&
        right !== undefined &&
        smallest !== undefined &&
        this.compareFn(right, smallest) < 0
      ) {
        smallestIndex = rightIndex;
      }

      if (smallestIndex === index) break;

      const temp = this.heap[index];
      const swap = this.heap[smallestIndex];
      if (temp !== undefined && swap !== undefined) {
        this.heap[index] = swap;
        this.heap[smallestIndex] = temp;
      }

      index = smallestIndex;
    }
  }
}

function defaultOrderFor(by: SortBy): SortOrder {
  return by === "length" || by === "gc" || by === "quality" ? "desc" : "asc";
}

/**
 * Sort sequences without creating a SequenceSorter instance.
 *
 * Convenience function for one-off sorting operations.
 * Returns a sorted array of all sequences.
 *
 * @param sequences - Async iterable of sequences to sort
 * @param options - Optional sorting configuration
 * @returns Promise resolving to sorted array
 *
 * @example
 * ```typescript
 * const sorted = await sortSequences(sequences, { by: 'gc', order: 'desc' });
 * console.log(`Highest GC: ${sorted[0].id}`);
 * ```
 */
