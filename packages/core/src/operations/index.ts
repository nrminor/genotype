import { Effect, Predicate, Schema, Stream, Result, type Types, type Cause } from "effect";
import { FastaWriter } from "@genotype-ts/core/formats";
import { JSONLParser, type JSONParseOptions, JSONParser } from "@genotype-ts/core/formats/json";
import { IOLayer } from "@genotype-ts/core/io/layers";
import type {
  AbstractSequence,
  AlignmentRecord,
  FastaSequence,
  FastqSequence,
  KmerSequence,
  MotifLocation,
  QualityScoreBearing,
  ValidGenomicRegion,
} from "@genotype-ts/core/types";
import { AmpliconProcessor } from "./amplicon";
import { CleanProcessor } from "./clean";
import { ConcatProcessor } from "./concat";
import { ConvertProcessor, type Fa2FqOptions, fa2fq, fq2fa } from "./convert";
import { FilterProcessor } from "./filter";
import { GrepProcessor } from "./grep";
import { type InterleaveOptions, InterleaveProcessor } from "./interleave";
import { LocateProcessor } from "./locate";
import {
  type FastqPairMergeOptions,
  type MergePairsOptions,
  MergePairsProcessor,
  splitMergePairsOptions,
} from "./merge-pairs";
import type { PairOptions } from "./pair";
import {
  type ReadPair,
  type PairWithOrphan,
  type KeepPairOptions,
  PairStreamProcessor,
  completePairs,
  sortPairs,
} from "./pair-stream";
import type { PairSortOptions } from "@genotype-ts/core/backend/types";
import { QualityProcessor } from "./quality";
import { rename } from "./rename";
import { replace } from "./replace";
import { RmdupProcessor } from "./rmdup";
import { SampleProcessor } from "./sample";
import { SortProcessor } from "./sort";
import { SplitProcessor, type SplitResult, type SplitSummary } from "./split";
import { type SequenceStats, SequenceStatsCalculator, type StatsOptions } from "./stats";
import { SubseqExtractor, type SubseqOptions } from "./subseq";
import * as Ops from "../internal/transform";
import * as Fastq from "../internal/write-fastq";
import { enumerate, type Position } from "../internal/enumerate";
import { Source, recordsOf, defaultBackend, rejectOrdinary } from "../internal/ordinary";
import { TranslateProcessor } from "./translate";
import type {
  AlignmentFilterOptions,
  AmpliconOptions,
  CleanOptions,
  ConcatOptions,
  ConvertOptions,
  FilterOptions,
  GrepOptions,
  LocateOptions,
  QualityOptions,
  RenameOptions,
  ReplaceOptions,
  RmdupOptions,
  SampleOptions,
  SortOptions,
  SplitOptions,
  TranslateOptions,
  ValidateOptions,
  WindowOptions,
} from "./types";
import { KmerSet, SequenceSet } from "./types";
import { type UniqueOptions, UniqueProcessor } from "./unique";
import { ValidateProcessor } from "./validate";
import { WindowsProcessor } from "./windows";

// Numbering belongs to the continued pipeline, not to the shape of a record.
type Origin<N extends boolean> = N extends true ? { readonly index: Position } : unknown;
type Policy<N extends boolean> = {
  finish<B extends AbstractSequence>(read: AbstractSequence & Origin<N>, edited: B): B & Origin<N>;
};
const ordinary: Policy<false> = { finish: (_, edited) => edited };
const preserve: Policy<true> = { finish: (read, edited) => ({ ...edited, index: read.index }) };
const enter = Symbol("enter");

type Sorted<A> = A extends FastqSequence
  ? FastqSequence
  : A extends FastaSequence
    ? FastaSequence
    : FastaSequence | FastqSequence;
type FilterFor<A> = FilterOptions &
  ([A] extends [AlignmentRecord]
    ? AlignmentFilterOptions
    : { readonly [K in keyof AlignmentFilterOptions]?: never });

// Unmigrated processors consume ordinary iterators. Reopen the processor on
// every traversal; this boundary cannot carry Stream chunks or typed failures.
function bridge<T>(iterate: () => AsyncIterable<T>): AsyncIterable<T> {
  return { [Symbol.asyncIterator]: () => iterate()[Symbol.asyncIterator]() };
}
function later<A extends AbstractSequence>(iterate: () => AsyncIterable<A>) {
  return seqops(bridge(iterate));
}

/**
 * Build a lazy pipeline with `seqops(asyncSource)` or `SeqOps.from(records)`.
 * Construction does not pull input. Iteration, `collect` and writers consume
 * the pipeline. Replaying it requires a replayable source.
 *
 * @example
 * ```ts
 * await seqops(new FastqParser().parseFile("reads.fq"))
 *   .filter({ minLength: 100 })
 *   .transform({ reverseComplement: true })
 *   .writeFastq("reversed.fq.gz")
 * ```
 */
export class SeqOps<
  T extends AbstractSequence & Origin<N>,
  N extends boolean = false,
> extends Source<T> {
  private constructor(
    records: Stream.Stream<T, Cause.YieldableError>,
    private readonly policy: Policy<N>
  ) {
    super(records);
  }

  static [enter]<A extends AbstractSequence>(source: AsyncIterable<A>) {
    return new SeqOps(recordsOf(source), ordinary);
  }

  /**
   * Read an array in chunks. Each consumption starts a new traversal.
   * Use `seqops` for an async iterable.
   */
  static from<A extends AbstractSequence>(records: ReadonlyArray<A>) {
    return new SeqOps(Stream.fromIterable(records, { chunkSize: 4096 }), ordinary);
  }

  /**
   * Create SeqOps pipeline from JSON file
   *
   * Parses JSON files containing sequence arrays. Supports both simple
   * array format and wrapped format with metadata. Suitable for datasets
   * under 100K sequences (loads entire file into memory).
   *
   * @param path - Path to JSON file
   * @param options - Parsing options (format, quality encoding)
   * @returns New SeqOps pipeline
   *
   * @example
   * ```typescript
   * await SeqOps.fromJSON('sequences.json')
   *   .filter({ minLength: 100 })
   *   .writeFasta('filtered.fa');
   * ```
   *
   * @performance O(n) memory - loads entire file. Use fromJSONL() for large datasets.
   */
  static fromJSON(path: string, options?: JSONParseOptions) {
    return later(() => new JSONParser().parseFile(path, options));
  }

  /**
   * Create SeqOps pipeline from JSONL (JSON Lines) file
   *
   * Parses JSONL files where each line is a separate JSON object.
   * Provides streaming with O(1) memory usage, suitable for datasets
   * with millions of sequences.
   *
   * @param path - Path to JSONL file
   * @param options - Parsing options (format, quality encoding)
   * @returns New SeqOps pipeline
   *
   * @example
   * ```typescript
   * // Stream large JSONL dataset
   * await SeqOps.fromJSONL('huge-dataset.jsonl')
   *   .filter({ minLength: 100 })
   *   .sample(1000)
   *   .writeFasta('sampled.fa');
   *
   * // Process FASTQ from JSONL
   * await SeqOps.fromJSONL('reads.jsonl', { format: 'fastq' })
   *   .quality({ minScore: 30 })
   *   .clean()
   *   .writeFastq('clean.fq');
   * ```
   *
   * @performance O(1) memory - streams line-by-line. Ideal for large files.
   */
  static fromJSONL(path: string, options?: JSONParseOptions) {
    return later(() => new JSONLParser().parseFile(path, options));
  }

  // Only processors that return the actual input records inherit numbering.
  private select(iterate: () => AsyncIterable<T>) {
    return new SeqOps(recordsOf(bridge(iterate)), this.policy);
  }

  /**
   * Attach a zero-based `index` where this operation appears. Selection can
   * leave gaps. Enumerate again to number the selected records consecutively.
   */
  enumerate() {
    return new SeqOps(this.records.pipe(enumerate), preserve);
  }

  /**
   * Edit each record synchronously. The second argument is the zero-based
   * position in this map's input, independent of an earlier `enumerate()`.
   * An enumerated pipeline carries its index even onto a fresh record.
   * Use Effect's `Stream.mapEffect` for effectful edits.
   *
   * @example
   * ```ts
   * seqops(new AlignmentParser().parseFile("reads.bam"))
   *   .map(Alignment.unmap)
   *   .transform({ reverseComplement: true })
   * ```
   */
  map<B extends AbstractSequence>(
    edit: (read: T, local: number) => B & (N extends true ? { readonly index?: Position } : unknown)
  ) {
    const records = this.records.pipe(
      Stream.map((read, local) => this.policy.finish<B>(read, edit(read, local)))
    );
    return new SeqOps(records, this.policy);
  }

  /**
   * Change sequence content in bounded batches. Options are checked now;
   * records are read only on consumption. A reversal reverses the corresponding
   * encoded quality, not the record order. For mapped reads, trim soft clips
   * before `map(Alignment.unmap)` and reverse only after detaching.
   */
  transform<const O extends Types.NoExcessProperties<Ops.TransformOptions<T>, O>>(options: O) {
    const selected = Result.getOrThrow(Ops.decodeTransform(options));
    const records = Ops.apply(this.records, selected, defaultBackend, (read, changed) =>
      this.policy.finish(read, changed)
    );
    return new SeqOps(records, this.policy);
  }

  /**
   * Keep records matching all selected conditions or a predicate.
   * The predicate's second argument counts candidates from zero. Selection
   * preserves the original record, including any enumerated `index`.
   *
   * @example
   * ```ts
   * reads.enumerate().filter((read, i) => i % 2 === 0 && read.length >= 100)
   * ```
   */
  filter(
    options: FilterFor<T> | ((seq: T, index: number) => boolean | Promise<boolean>)
  ): SeqOps<T, N> {
    if (Predicate.isFunction(options)) return this.select(() => this.filterWithPredicate(options));
    return this.select(() => new FilterProcessor().process(this, options));
  }

  private async *filterWithPredicate(
    predicate: (seq: T, index: number) => boolean | Promise<boolean>
  ) {
    let index = 0;
    for await (const seq of this) if (await predicate(seq, index++)) yield seq;
  }

  /**
   * Filter sequences based on membership in a SequenceSet
   *
   * Efficiently filters the stream based on whether sequences are
   * present in the provided set. Useful for contamination removal,
   * whitelist/blacklist filtering, and set-based operations.
   *
   * @param set - SequenceSet to filter against
   * @param options - Filtering options
   * @returns Filtered SeqOps instance
   *
   * @example
   * ```typescript
   * // Remove contamination sequences
   * const contaminants = await seqops(new FastaParser().parseFile("contaminants.fasta")).collectSet();
   * await seqops(new FastqParser().parseFile("reads.fastq"))
   *   .filterBySet(contaminants, { exclude: true })
   *   .writeFastq("clean_reads.fastq");
   * ```
   *
   * @example
   * ```typescript
   * // Keep only sequences in whitelist
   * const whitelist = await seqops(new FastaParser().parseFile("approved.fasta")).collectSet();
   * await seqops(new FastaParser().parseFile("candidates.fasta"))
   *   .filterBySet(whitelist, { exclude: false })
   *   .writeFasta("approved_candidates.fasta");
   * ```
   *
   * @example
   * ```typescript
   * // Filter by sequence ID instead of sequence content
   * const idSet = await seqops(new FastaParser().parseFile("targets.fasta")).collectSet();
   * seqops(new FastaParser().parseFile("all_sequences.fasta"))
   *   .filterBySet(idSet, { by: "id" });
   * ```
   */
  filterBySet<U extends AbstractSequence>(
    set: SequenceSet<U>,
    options?: { exclude?: boolean; by?: "sequence" | "id" }
  ): SeqOps<T, N> {
    const { exclude = false, by = "sequence" } = options || {};
    return this.filter((seq) => {
      let inSet: boolean;
      if (by === "sequence") {
        inSet = set.has(seq.sequence.toString());
      } else {
        inSet = set.toArray().some((s) => s.id === seq.id);
      }
      return exclude ? !inSet : inSet;
    });
  }

  /**
   * Extract amplicons via primer sequences
   *
   * Finds primer pairs within sequences and extracts the amplified regions.
   * Supports mismatch tolerance, degenerate bases (IUPAC codes), windowed search
   * for long-read performance, canonical matching for BED-extracted primers,
   * and flexible region extraction. Provides complete seqkit amplicon parity
   * with enhanced biological validation and type safety.
   *
   * @example
   * ```typescript
   * // Simple amplicon extraction (90% use case)
   * seqops(sequences)
   *   .amplicon('ATCGATCG', 'CGATCGAT')
   *   .writeFasta('amplicons.fasta');
   *
   * // With mismatch tolerance (common case)
   * seqops(sequences)
   *   .amplicon('ATCGATCG', 'CGATCGAT', 2)
   *   .filter({ minLength: 50 });
   *
   * // Single primer (auto-canonical matching)
   * seqops(sequences)
   *   .amplicon('UNIVERSAL_PRIMER')
   *   .stats();
   *
   * // Real-world COVID-19 diagnostics
   * seqops(samples)
   *   .quality({ minScore: 20 })
   *   .amplicon(
   *     primer.literal("ACCAGGAACTAATCAGACAAG"),     // N gene forward
   *     primer.literal("CAAAGACCAATCCTACCATGAG"),    // N gene reverse
   *     2                                  // Allow sequencing errors
   *   )
   *   .validate({ sequenceType: 'dna', allowAmbiguous: false });
   *
   * // Long reads with windowed search (massive performance boost)
   * seqops(nanoporeReads)
   *   .amplicon('FORWARD', 'REVERSE', {
   *     searchWindow: { forward: 200, reverse: 200 }  // 100x+ speedup
   *   });
   *
   * // Advanced features (10% use case)
   * seqops(sequences)
   *   .amplicon({
   *     forwardPrimer: primer.literal("ACCAGGAACTAATCAGACAAG"),
   *     reversePrimer: primer.literal("CAAAGACCAATCCTACCATGAG"),
   *     maxMismatches: 3,                             // Long-read tolerance
   *     canonical: true,                              // BED-extracted primers
   *     flanking: true,                               // Include primer context
   *     region: '-100:100',                           // Biological context
   *     searchWindow: { forward: 200, reverse: 200 }, // Performance optimization
   *     outputMismatches: true                        // Debug information
   *   })
   *   .rmdup('sequence')
   *   .writeFasta('advanced_amplicons.fasta');
   * ```
   */
  amplicon(forwardPrimer: string): SeqOps<AbstractSequence>;
  amplicon(forwardPrimer: string, reversePrimer: string): SeqOps<AbstractSequence>;
  amplicon(
    forwardPrimer: string,
    reversePrimer: string,
    maxMismatches: number
  ): SeqOps<AbstractSequence>;
  amplicon(
    forwardPrimer: string,
    reversePrimer: string,
    options: Partial<AmpliconOptions>
  ): SeqOps<AbstractSequence>;
  amplicon(options: AmpliconOptions): SeqOps<AbstractSequence>;
  amplicon(
    forwardPrimer: string | AmpliconOptions,
    reversePrimer?: string,
    maxMismatchesOrOptions?: number | Partial<AmpliconOptions>
  ): SeqOps<AbstractSequence> {
    let options: AmpliconOptions;
    if (!Predicate.isString(forwardPrimer)) {
      options = forwardPrimer;
    } else if (reversePrimer === undefined) {
      options = { forwardPrimer };
    } else if (maxMismatchesOrOptions === undefined) {
      options = { forwardPrimer, reversePrimer };
    } else if (Predicate.isNumber(maxMismatchesOrOptions)) {
      options = { forwardPrimer, reversePrimer, maxMismatches: maxMismatchesOrOptions };
    } else {
      options = { forwardPrimer, reversePrimer, ...maxMismatchesOrOptions };
    }
    return later(() => new AmpliconProcessor().process(this, options));
  }

  /**
   * Clean and sanitize sequences
   *
   * Fix common issues in sequence data such as gaps, ambiguous bases,
   * and whitespace.
   *
   * @param options - Clean options
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences)
   *   .clean({ removeGaps: true })
   *   .clean({ replaceAmbiguous: true, replaceChar: 'N' })
   *   .clean({ trimWhitespace: true, removeEmpty: true })
   * ```
   */
  clean(options: CleanOptions): SeqOps<AbstractSequence> {
    return later(() => new CleanProcessor().process(this, options));
  }

  /**
   * FASTQ quality operations
   *
   * Filter, trim, and bin sequences based on quality scores.
   * For SAM/BAM records, select measured reads first. Detach them with
   * `map(Alignment.unmap)` before trimming by quality.
   *
   * @param options - Quality filtering, trimming, and binning options
   * @returns New SeqOps instance for chaining
   *
   * @example Basic filtering
   * ```typescript
   * seqops(sequences)
   *   .quality({ minScore: 20 })
   * ```
   *
   * @example Quality trimming
   * ```typescript
   * seqops(sequences)
   *   .quality({ trim: true, trimThreshold: 20, trimWindow: 4 })
   * ```
   *
   * @example Quality binning for compression
   * ```typescript
   * seqops(sequences)
   *   .quality({ bins: 3, preset: 'illumina' })
   * ```
   *
   * @example Combined operations
   * ```typescript
   * seqops(sequences)
   *   .quality({
   *     minScore: 20,        // 1. Filter low quality
   *     trim: true,          // 2. Trim ends
   *     bins: 3,             // 3. Bin for compression
   *     preset: 'illumina'
   *   })
   * ```
   *
   * @example Custom binning boundaries
   * ```typescript
   * seqops(sequences)
   *   .quality({ bins: 2, boundaries: [25] })
   * ```
   */
  quality<U extends T & (QualityScoreBearing | AlignmentRecord)>(
    this: SeqOps<U, N>,
    options: QualityOptions
  ): SeqOps<Ops.Changed<U>>;
  quality(
    this: AsyncIterable<AbstractSequence & (QualityScoreBearing | AlignmentRecord)>,
    options: QualityOptions
  ): SeqOps<AbstractSequence> {
    return later(() => new QualityProcessor().process(this, options));
  }

  /**
   * Convert FASTQ quality score encodings
   *
   * Convert quality scores between different encoding schemes (Phred+33, Phred+64, Solexa).
   * Requires measured quality; a raw alignment may lack it.
   *
   * @param options - Conversion options
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * // Primary workflow: Auto-detect source encoding (matches seqkit)
   * seqops(legacyData)
   *   .convert({ targetEncoding: 'phred33' })
   *   .writeFastq('modernized.fastq');
   *
   * // Legacy Illumina 1.3-1.7 to modern standard
   * seqops(illumina15Data)
   *   .convert({
   *     sourceEncoding: 'phred64',  // Skip detection for known encoding
   *     targetEncoding: 'phred33'   // Modern standard
   *   })
   *
   * // Real-world pipeline: QC → standardize encoding → analysis
   * const results = await seqops(mixedEncodingFiles)
   *   .quality({ minScore: 20 })           // Filter first
   *   .convert({ targetEncoding: 'phred33' })  // Standardize
   *   .stats({ detailed: true });
   * ```
   */
  convert<U extends T & (QualityScoreBearing | AlignmentRecord)>(
    this: SeqOps<U, N>,
    options: ConvertOptions
  ): SeqOps<Ops.Changed<U>>;
  convert(
    this: AsyncIterable<AbstractSequence & (QualityScoreBearing | AlignmentRecord)>,
    options: ConvertOptions
  ): SeqOps<AbstractSequence> {
    return later(() => new ConvertProcessor().process(this, options));
  }

  /**
   * Convert FASTA sequences to FASTQ format
   *
   * Converts FASTA sequences to FASTQ by adding uniform quality scores.
   * This method is only available when working with FASTA sequences and
   * will cause a compile-time error if called on FASTQ sequences.
   *
   * @param options - Conversion options with compile-time validation for literal values
   * @returns New SeqOps instance with FASTQ sequences
   *
   * @example
   * ```typescript
   * // Convert with default quality (Phred+33 score 40)
   * await seqops(fastaSeqs)
   *   .toFastqSequence()
   *   .writeFastq('output.fastq');
   *
   * // Convert with custom quality character
   * await seqops(fastaSeqs)
   *   .toFastqSequence({ quality: 'I' }) // Valid
   *   .writeFastq('output.fastq');
   *
   * // These will cause compile-time errors:
   * // seqops(fastaSeqs).toFastqSequence({ quality: '€' }); // Invalid character
   * // seqops(fastqSeqs).toFastqSequence(); // Cannot convert FASTQ to FASTQ
   * ```
   */
  toFastqSequence<U extends T & FastaSequence>(
    this: SeqOps<U, N>,
    options?: Fa2FqOptions
  ): SeqOps<FastqSequence> {
    return later(() => fa2fq(this, options));
  }

  /**
   * Convert FASTQ sequences to FASTA format
   *
   * Converts FASTQ sequences to FASTA by removing quality scores.
   * This method is only available when working with FASTQ sequences and
   * will cause a compile-time error if called on FASTA sequences.
   *
   * @param options - Conversion options
   * @returns New SeqOps instance with FASTA sequences
   *
   * @example
   * ```typescript
   * // Convert FASTQ to FASTA for BLAST database
   * await seqops(fastqSeqs)
   *   .toFastaSequence()
   *   .writeFasta('blast_db.fasta');
   *
   * // Preserve quality metrics for QC tracking
   * await seqops(fastqSeqs)
   *   .toFastaSequence({ includeQualityStats: true })
   *   .writeFasta('assembly_input.fasta');
   *
   * // This will cause a compile-time error:
   * // seqops(fastaSeqs).toFastaSequence(); // Cannot convert FASTA to FASTA
   * ```
   */
  toFastaSequence<U extends T & FastqSequence>(
    this: SeqOps<U, N>,
    options?: Record<string, never>
  ): SeqOps<FastaSequence> {
    return later(() => fq2fa(this, options));
  }

  /**
   * Validate sequences
   *
   * Check sequences for validity and optionally fix or reject invalid ones.
   *
   * @param options - Validation options
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences)
   *   .validate({ sequenceType: 'dna', allowAmbiguous: false, action: 'reject' })
   *   .validate({ sequenceType: 'dna', action: 'fix', fixChar: 'N' })
   * ```
   */
  validate(options: ValidateOptions): SeqOps<AbstractSequence> {
    return later(() => new ValidateProcessor().process(this, options));
  }

  /**
   * Search sequences by pattern
   *
   * Pattern matching and filtering similar to Unix grep. Supports both
   * simple string patterns and complex options for advanced use cases.
   *
   * @example
   * ```typescript
   * // Simple sequence search (most common case)
   * seqops(sequences)
   *   .grep('ATCG')                    // Search sequences for 'ATCG'
   *   .grep(/^chr\d+/, 'id')           // Search IDs with regex
   *
   * // Advanced options for complex scenarios
   * seqops(sequences)
   *   .grep({
   *     pattern: 'ATCGATCG',
   *     target: 'sequence',
   *     allowMismatches: 2,
   *     searchBothStrands: true
   *   })
   * ```
   */
  grep(pattern: string): SeqOps<T, N>;
  grep(pattern: RegExp): SeqOps<T, N>;
  grep(pattern: string, target: "sequence" | "id" | "description"): SeqOps<T, N>;
  grep(pattern: RegExp, target: "sequence" | "id" | "description"): SeqOps<T, N>;
  grep(options: GrepOptions): SeqOps<T, N>;
  grep(
    pattern: string | RegExp | GrepOptions,
    target: "sequence" | "id" | "description" = "sequence"
  ): SeqOps<T, N> {
    const options: GrepOptions =
      !Predicate.isString(pattern) && "pattern" in pattern
        ? pattern // TypeScript knows this is GrepOptions
        : { pattern, target }; // TypeScript knows pattern is string | RegExp here
    return this.select(() => new GrepProcessor().process(this, options));
  }

  /**
   * Concatenate multiple sequence files into a single pipeline
   *
   * Static factory function that creates a SeqOps pipeline from multiple files.
   * Elegant API for combining sequence sources with simple duplicate handling.
   *
   * @param filePaths - Array of file paths to concatenate
   * @param handleDuplicateIds - How to handle duplicate IDs: 'suffix' | 'ignore' (default: 'ignore')
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * // Simple concatenation
   * const combined = SeqOps.concat(['file1.fasta', 'file2.fasta']);
   *
   * // With duplicate ID suffixing
   * const merged = SeqOps.concat(['db1.fa', 'db2.fa'], 'suffix')
   *   .filter({ minLength: 100 })
   *   .writeFasta('combined.fa');
   * ```
   */
  static concat(
    filePaths: string[],
    handleDuplicateIds: "suffix" | "ignore" = "ignore"
  ): SeqOps<AbstractSequence> {
    const idConflictResolution: "suffix" | "ignore" =
      handleDuplicateIds === "suffix" ? "suffix" : "ignore";
    const emptySource = SeqOps.from<FastaSequence>([]);
    const options: ConcatOptions = {
      sources: filePaths,
      idConflictResolution,
    };
    return later(() => new ConcatProcessor().process(emptySource, options));
  }

  /**
   * Concatenate sequences from multiple sources
   *
   * Combines sequences from multiple file paths and/or AsyncIterables with
   * sophisticated ID conflict resolution. Maintains streaming behavior for
   * memory efficiency with large datasets.
   *
   * @param sources - Array of file paths and/or AsyncIterables to concatenate
   * @param options - Concatenation options (optional)
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * // Simple concatenation from files
   * seqops(sequences)
   *   .concat(['file1.fasta', 'file2.fasta'])
   *   .concat([anotherAsyncIterable])
   *
   * // Advanced options for complex scenarios
   * seqops(sequences)
   *   .concat(['file1.fasta', 'file2.fasta'], {
   *     idConflictResolution: 'suffix',
   *     validateFormats: true,
   *     sourceLabels: ['batch1', 'batch2'],
   *     onProgress: (processed, total, source) =>
   *       console.log(`Processed ${processed} from ${source}`)
   *   })
   * ```
   */
  concat(
    sources: Array<string | AsyncIterable<AbstractSequence>>,
    options?: Omit<ConcatOptions, "sources">
  ): SeqOps<AbstractSequence> {
    const fullOptions: ConcatOptions = { ...options, sources };
    return later(() => new ConcatProcessor().process(this, fullOptions));
  }

  /**
   * Extract subsequences
   *
   * Mirrors `seqkit subseq` functionality for region extraction.
   *
   * @param options - Extraction options
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences)
   *   .subseq({
   *     region: "100:500",
   *     upstream: 50,
   *     downstream: 50
   *   })
   * ```
   */
  subseq(
    options: SubseqOptions
  ): SeqOps<
    T extends QualityScoreBearing ? AbstractSequence & QualityScoreBearing : AbstractSequence
  >;
  subseq(options: SubseqOptions): SeqOps<AbstractSequence> {
    return later(() => new SubseqExtractor().extract(this, options));
  }

  /**
   * Generate sliding windows (k-mers) from sequences
   *
   * Extracts overlapping or non-overlapping windows from sequences with
   * compile-time k-mer size tracking. Essential for k-mer analysis,
   * motif discovery, and sequence decomposition.
   *
   * @param size - Window size (k-mer size)
   * @returns New SeqOps instance with KmerSequence<K> type
   *
   * @example
   * ```typescript
   * // Simple usage - just specify size
   * const kmers = await seqops(sequences).windows(21).toArray();
   *
   * // With options - step, circular, greedy modes
   * seqops(sequences).windows(21, { step: 3, circular: true })
   *
   * // Non-overlapping tiles
   * seqops(sequences).windows(100, { step: 100 })
   *
   * // Greedy mode - include short final window
   * seqops(sequences).windows(50, { greedy: true })
   * ```
   */
  windows<K extends number>(size: K): SeqOps<KmerSequence<K>>;

  /**
   * Generate sliding windows (k-mers) from sequences with options
   *
   * @param size - Window size (k-mer size)
   * @param options - Additional window options (step, circular, greedy, etc.)
   * @returns New SeqOps instance with KmerSequence<K> type
   */
  windows<K extends number>(
    size: K,
    options: Omit<WindowOptions<K>, "size">
  ): SeqOps<KmerSequence<K>>;

  /**
   * Generate sliding windows (k-mers) from sequences (legacy object form)
   *
   * @param options - Window generation options with k-mer size
   * @returns New SeqOps instance with KmerSequence<K> type
   */
  windows<K extends number>(options: WindowOptions<K>): SeqOps<KmerSequence<K>>;
  windows<K extends number>(
    sizeOrOptions: K | WindowOptions<K>,
    maybeOptions?: Omit<WindowOptions<K>, "size">
  ): SeqOps<KmerSequence<K>> {
    const options = Predicate.isNumber(sizeOrOptions)
      ? { ...maybeOptions, size: sizeOrOptions }
      : sizeOrOptions;
    return later(() => new WindowsProcessor<K>().process(this, options));
  }

  /**
   * Alias for `.windows()` - emphasizes sliding window concept
   *
   * @param size - Window size
   * @returns SeqOps yielding KmerSequence objects
   */
  sliding<K extends number>(size: K): SeqOps<KmerSequence<K>>;
  sliding<K extends number>(
    size: K,
    options: Omit<WindowOptions<K>, "size">
  ): SeqOps<KmerSequence<K>>;
  sliding<K extends number>(options: WindowOptions<K>): SeqOps<KmerSequence<K>>;
  sliding<K extends number>(
    sizeOrOptions: K | WindowOptions<K>,
    maybeOptions?: Omit<WindowOptions<K>, "size">
  ): SeqOps<KmerSequence<K>> {
    return Predicate.isNumber(sizeOrOptions)
      ? this.windows(sizeOrOptions, maybeOptions ?? {})
      : this.windows(sizeOrOptions);
  }

  /**
   * Alias for `.windows()` - emphasizes k-mer generation
   *
   * @param size - K-mer size
   * @returns SeqOps yielding KmerSequence objects
   */
  kmers<K extends number>(size: K): SeqOps<KmerSequence<K>>;
  kmers<K extends number>(
    size: K,
    options: Omit<WindowOptions<K>, "size">
  ): SeqOps<KmerSequence<K>>;
  kmers<K extends number>(options: WindowOptions<K>): SeqOps<KmerSequence<K>>;
  kmers<K extends number>(
    sizeOrOptions: K | WindowOptions<K>,
    maybeOptions?: Omit<WindowOptions<K>, "size">
  ): SeqOps<KmerSequence<K>> {
    return Predicate.isNumber(sizeOrOptions)
      ? this.windows(sizeOrOptions, maybeOptions ?? {})
      : this.windows(sizeOrOptions);
  }

  /**
   * Take first n sequences
   *
   * Mirrors `seqkit head` functionality.
   *
   * @param n - Number of sequences to take
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences).head(1000)
   * ```
   */
  head(n: number): SeqOps<T, N> {
    return this.select(() => take(this, n));
  }

  /**
   * Take first N sequences (alias for head)
   *
   * Returns the first N sequences from the stream. This is an alias for
   * `head()` provided for developers familiar with this naming convention.
   *
   * Mirrors `seqkit head` functionality.
   *
   * @param n - Number of sequences to take
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences).take(1000)
   * ```
   */
  take(n: number): SeqOps<T, N> {
    return this.head(n);
  }

  /**
   * Sample sequences from the stream
   *
   * Supports two modes: exact count sampling with strategy selection, or
   * fraction-based streaming sampling for large datasets.
   *
   * @example Quick sampling (default reservoir strategy)
   * ```typescript
   * seqops(new FastqParser().parseFile("input.fastq")).sample(1000)  // Exactly 1000 sequences
   * ```
   *
   * @example Fraction-based streaming
   * ```typescript
   * seqops(new FastqParser().parseFile("huge.fastq")).sample({ fraction: 0.1 })  // ~10% of sequences
   * ```
   *
   * @example Reproducible paired-end sampling
   * ```typescript
   * const seed = 42;
   * seqops(new FastqParser().parseFile("R1.fastq")).sample({ fraction: 0.05, seed })
   * seqops(new FastqParser().parseFile("R2.fastq")).sample({ fraction: 0.05, seed })
   * ```
   *
   * @param count - Number of sequences to sample
   * @param strategy - Sampling strategy ('reservoir', 'systematic', or 'random')
   * @param options - Detailed sampling options
   */
  sample(count: number): SeqOps<T, N>;
  sample(count: number, strategy: "random" | "systematic" | "reservoir"): SeqOps<T, N>;
  sample(options: SampleOptions): SeqOps<T, N>;
  sample(
    count: number | SampleOptions,
    strategy: "random" | "systematic" | "reservoir" = "reservoir"
  ): SeqOps<T, N> {
    const options: SampleOptions = Predicate.isNumber(count)
      ? { n: count, strategy } // Simple count with optional strategy
      : count; // Full options object provided
    return this.select(() => new SampleProcessor().process(this, options));
  }

  /**
   * Sort a stream of FASTA or FASTQ records. The default is ascending raw
   * sequence bytes, then raw quality bytes for FASTQ. Native sorting defaults to
   * external mode with Zstandard-compressed spills. WASM only sorts in memory.
   * Use memory mode for empty FASTA sequences or records near the 1 GiB spill block limit.
   *
   * @param options - Sort criteria and options
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * // Sort by length for compression optimization
   * seqops(sequences)
   *   .sort({ by: 'length', order: 'desc' })
   *
   * // Sort by GC content for clustering similar sequences
   * seqops(sequences)
   *   .sort({ by: 'gc', order: 'asc' })
   *
   * ```
   */
  sort(options?: SortOptions): SeqOps<Sorted<T>>;
  sort(options: SortOptions = {}): SeqOps<AbstractSequence> {
    return later(() => new SortProcessor().process(this, options));
  }

  /**
   * Sort with a JavaScript comparator. Collects all records in memory and never spills.
   */
  sortWith(compare: (a: T, b: T) => number): SeqOps<T, N> {
    return this.select(() => compareInMemory(this, compare));
  }

  /**
   * Sort sequences by length (convenience method)
   *
   * @param order - Sort order: 'asc' or 'desc' (default: 'asc')
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences)
   *   .sortByLength('desc')  // Longest first for compression
   *   .sortByLength()        // Shortest first (default)
   * ```
   */
  sortByLength(order: "asc" | "desc" = "asc"): SeqOps<Sorted<T>> {
    return this.sort({ by: "length", order });
  }

  /**
   * Sort sequences by ID (convenience method)
   *
   * @param order - Sort order: 'asc' or 'desc' (default: 'asc')
   * @returns New SeqOps instance for chaining
   */
  sortById(order: "asc" | "desc" = "asc"): SeqOps<Sorted<T>> {
    return this.sort({ by: "id", order });
  }

  /**
   * Sort sequences by GC content (convenience method)
   *
   * @param order - Sort order: 'asc' or 'desc' (default: 'asc')
   * @returns New SeqOps instance for chaining
   */
  sortByGC(order: "asc" | "desc" = "asc"): SeqOps<Sorted<T>> {
    return this.sort({ by: "gc", order });
  }

  /**
   * Remove duplicate sequences
   *
   * High-performance deduplication using probabilistic Bloom filters or
   * exact Set-based approaches. Supports both simple deduplication and
   * advanced configuration for large datasets.
   *
   * @example
   * ```typescript
   * // Simple deduplication (most common cases)
   * seqops(sequences)
   *   .rmdup('sequence')               // Remove sequence duplicates
   *   .rmdup('id', true)               // Remove ID duplicates (exact)
   *
   * // Advanced options for large datasets
   * seqops(sequences)
   *   .rmdup({
   *     by: 'both',
   *     expectedUnique: 5_000_000,
   *     falsePositiveRate: 0.0001
   *   })
   * ```
   */
  rmdup(by: "sequence" | "id" | "both"): SeqOps<T, N>;
  rmdup(by: "sequence" | "id" | "both", exact: boolean): SeqOps<T, N>;
  rmdup(options: RmdupOptions): SeqOps<T, N>;
  rmdup(by: "sequence" | "id" | "both" | RmdupOptions, exact: boolean = false): SeqOps<T, N> {
    const options: RmdupOptions = Predicate.isString(by)
      ? { by, exact } // Simple by + exact parameters
      : by; // Full options object provided
    return this.select(() => new RmdupProcessor().process(this, options));
  }

  /**
   * Rename duplicated sequence IDs
   *
   * Appends numeric suffixes to duplicate IDs to ensure uniqueness.
   * Useful after merging datasets or processing PCR replicates.
   *
   * @param options - Rename options
   * @returns New SeqOps with unique IDs
   *
   * @example
   * ```typescript
   * // Basic usage - duplicates get "_2", "_3" suffixes
   * seqops(sequences).rename();
   *
   * // Rename all occurrences including first
   * seqops(sequences).rename({ renameFirst: true, startNum: 1 });
   * // Result: "id_1", "id_2", "id_3"
   * ```
   */
  rename(options?: RenameOptions): SeqOps<Ops.Changed<T>>;
  rename(options?: RenameOptions): SeqOps<AbstractSequence> {
    return later(() => rename(this, options));
  }

  /**
   * Remove duplicate sequences with configurable deduplication strategies
   *
   * Streaming deduplication with multiple key extraction methods and
   * conflict resolution strategies. Memory-efficient for large datasets
   * when using the default "first" strategy.
   *
   * @param options - Deduplication options
   * @returns New SeqOps with deduplicated sequences
   *
   * @example
   * ```typescript
   * // Remove duplicate sequences (most common)
   * seqops(sequences).unique();
   *
   * // Remove sequences with duplicate IDs
   * seqops(sequences).unique({ by: "id" });
   *
   * // Case-insensitive sequence deduplication
   * seqops(sequences).unique({ by: "sequence", caseSensitive: false });
   * ```
   *
   * @example
   * ```typescript
   * // Keep longest when duplicates found
   * seqops(sequences).unique({
   *   by: "sequence",
   *   conflictResolution: "longest"
   * });
   *
   * // Keep highest quality reads (FASTQ only)
   * seqops(reads).unique({
   *   by: "sequence",
   *   conflictResolution: "highest-quality"
   * });
   * ```
   *
   * @example
   * ```typescript
   * // Custom deduplication key
   * seqops(sequences).unique({
   *   by: (seq) => seq.id.split("_")[0]  // Group by ID prefix
   * });
   * ```
   */
  unique(options?: UniqueOptions): SeqOps<T, N> {
    return this.select(() => new UniqueProcessor<T>().process(this, options || {}));
  }

  /**
   * Replace sequence names/content by regular expression
   *
   * Performs pattern-based substitution on sequence IDs (default) or
   * sequence content (FASTA only). Supports capture variables, special
   * placeholders ({nr}, {kv}, {fn}), and grep-style filtering.
   *
   * @param options - Replace options with pattern and replacement string
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * // Remove descriptions from sequence IDs
   * seqops(sequences).replace({ pattern: '\\s.+', replacement: '' })
   *
   * // Add prefix to all sequence IDs
   * seqops(sequences).replace({ pattern: '^', replacement: 'PREFIX_' })
   *
   * // Use capture variables to restructure IDs
   * seqops(sequences).replace({
   *   pattern: '^(\\w+)_(\\w+)',
   *   replacement: '$2_$1'
   * })
   *
   * // Key-value lookup from file
   * seqops(sequences).replace({
   *   pattern: '^(\\w+)',
   *   replacement: '$1_{kv}',
   *   kvFile: 'aliases.txt'
   * })
   * ```
   */
  replace(options: ReplaceOptions): SeqOps<AbstractSequence> {
    return later(() => replace(this, options));
  }

  /**
   * Translate DNA/RNA sequences to proteins
   *
   * High-performance protein translation supporting all 31 NCBI genetic codes
   * with progressive disclosure for optimal developer experience.
   *
   * @param geneticCode - Genetic code number (1-33) or full options object
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * // Simple cases (90% of usage)
   * seqops(sequences)
   *   .translate()                     // Standard genetic code, frame +1
   *   .translate(2)                    // Vertebrate mitochondrial code
   *
   * // Advanced options (10% of usage)
   * seqops(sequences)
   *   .translate({
   *     geneticCode: 1,
   *     orfsOnly: true,
   *     minOrfLength: 30
   *   })
   * ```
   */
  translate(geneticCode?: number | TranslateOptions): SeqOps<FastaSequence> {
    const options: TranslateOptions = Predicate.isNumber(geneticCode)
      ? { geneticCode } // Simple: just genetic code, use defaults
      : geneticCode || {}; // Full options object or empty defaults
    return later(() => new TranslateProcessor().process(this, options));
  }

  /**
   * Translate using mitochondrial genetic code (convenience method)
   *
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences)
   *   .translateMito()  // Genetic code 2 - Vertebrate Mitochondrial
   * ```
   */
  translateMito(): SeqOps<FastaSequence> {
    return this.translate({ geneticCode: 2 });
  }

  /**
   * Translate all 6 reading frames (convenience method)
   *
   * @param geneticCode - Genetic code to use (default: 1 = Standard)
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences)
   *   .translateAllFrames()    // All frames with standard code
   *   .translateAllFrames(2)   // All frames with mito code
   * ```
   */
  translateAllFrames(geneticCode: number = 1): SeqOps<FastaSequence> {
    return this.translate({
      geneticCode,
      allFrames: true,
    });
  }

  /**
   * Find and translate open reading frames (convenience method)
   *
   * @param minLength - Minimum ORF length in amino acids (default: 30)
   * @param geneticCode - Genetic code to use (default: 1 = Standard)
   * @returns New SeqOps instance for chaining
   *
   * @example
   * ```typescript
   * seqops(sequences)
   *   .translateOrf()          // Default: 30 aa minimum
   *   .translateOrf(100)       // 100 aa minimum
   *   .translateOrf(50, 2)     // 50 aa minimum, mito code
   * ```
   */
  translateOrf(minLength: number = 30, geneticCode: number = 1): SeqOps<FastaSequence> {
    return this.translate({
      geneticCode,
      orfsOnly: true,
      minOrfLength: minLength,
      convertStartCodons: true,
    });
  }

  /**
   * Split sequences into multiple files
   *
   * Terminal operation that writes pipeline sequences to separate files
   * with comprehensive seqkit split/split2 compatibility. Integrates seamlessly
   * with all SeqOps pipeline operations for sophisticated genomic workflows.
   *
   * @param options - Split configuration options
   * @returns Promise resolving to split results summary
   *
   * @example
   * ```typescript
   * // Basic usage - split after processing
   * const result = await seqops(sequences)
   *   .filter({ minLength: 100 })
   *   .clean({ removeGaps: true })
   *   .split({ mode: 'by-size', sequencesPerFile: 1000 });
   *
   * // Real-world genomics: Quality control → split for parallel processing
   * const qcResults = await seqops(rawReads)
   *   .quality({ minScore: 20, trim: true })      // Quality filter
   *   .filter({ minLength: 50, maxLength: 150 })  // Length filter
   *   .clean({ removeAmbiguous: true })           // Clean sequences
   *   .split({ mode: 'by-length', basesPerFile: 1000000 }); // 1MB chunks
   *
   * // Genome assembly: Split chromosomes for parallel analysis
   * const chrResults = await seqops(genome)
   *   .grep({ pattern: /^chr[1-9]/, target: 'id' })  // Autosomal only
   *   .transform({ upperCase: true })                // Normalize case
   *   .split({ mode: 'by-id', idRegex: 'chr(\\d+)' }); // Group by chromosome
   *
   * // Amplicon sequencing: Process primers → split by target
   * const amplicons = await seqops(sequences)
   *   .grep({ pattern: forwardPrimer, target: 'sequence' })  // Has forward primer
   *   .grep({ pattern: reversePrimer, target: 'sequence' })  // Has reverse primer
   *   .subseq({ region: '20:-20' })                         // Trim primers
   *   .split({ mode: 'by-parts', numParts: 8 });            // Parallel processing
   *
   * console.log(`Created ${result.filesCreated.length} files`);
   * ```
   */
  async split(options: SplitOptions): Promise<SplitSummary> {
    const processor = new SplitProcessor();
    return processor.split(this, options);
  }

  /**
   * Split sequences with streaming results for advanced processing
   *
   * Returns AsyncIterable of split results following the locate() pattern.
   * Enables sophisticated post-processing workflows where each split result
   * needs individual handling during the splitting process.
   *
   * @param options - Split configuration options
   * @returns AsyncIterable of split results for processing
   *
   * @example
   * ```typescript
   * // Basic streaming - process each split file as it's created
   * for await (const result of seqops(sequences).splitToStream(options)) {
   *   await compressFile(result.outputFile);
   *   console.log(`Split ${result.sequenceCount} sequences to ${result.outputFile}`);
   * }
   *
   * // Large genome processing: Split → compress → upload pipeline
   * for await (const chunk of seqops(largeGenome).splitToStream({
   *   mode: 'by-length',
   *   basesPerFile: 50_000_000 // 50MB chunks
   * })) {
   *   // Process each chunk immediately to manage memory
   *   await compressWithBgzip(chunk.outputFile);
   *   await uploadToCloud(chunk.outputFile + '.gz');
   *   await deleteLocalFile(chunk.outputFile); // Clean up
   *   console.log(`Processed chunk ${chunk.partId}: ${chunk.sequenceCount} sequences`);
   * }
   *
   * // Quality control: Split → validate → report pipeline
   * const qualityReports = [];
   * for await (const batch of seqops(sequencingRun).splitToStream({
   *   mode: 'by-size',
   *   sequencesPerFile: 10000
   * })) {
   *   const qc = await runQualityControl(batch.outputFile);
   *   qualityReports.push({
   *     file: batch.outputFile,
   *     sequences: batch.sequenceCount,
   *     qcScore: qc.overallScore
   *   });
   * }
   * ```
   */
  async *splitToStream(options: SplitOptions): AsyncIterable<SplitResult> {
    const processor = new SplitProcessor();
    yield* processor.process(this, options);
  }

  /**
   * Split by sequence count (convenience method)
   *
   * Most common splitting mode - divide sequences into files with N sequences each.
   * Ideal for creating manageable chunks for parallel processing.
   *
   * @param sequencesPerFile - Number of sequences per output file
   * @param outputDir - Output directory (default: './split')
   * @returns Promise resolving to split results
   *
   * @example
   * ```typescript
   * // Simple case - just split
   * await seqops(sequences).splitBySize(1000);
   *
   * // Common workflow: Filter → process → split for downstream analysis
   * await seqops(rawSequences)
   *   .filter({ minLength: 100 })
   *   .clean({ removeGaps: true })
   *   .splitBySize(5000, './chunks');
   *
   * // RNA-seq: Quality filter → deduplicate → split for differential expression
   * await seqops(rnaseqReads)
   *   .quality({ minScore: 20 })
   *   .rmdup({ by: 'sequence' })
   *   .splitBySize(100000, './de-analysis');
   * ```
   */
  async splitBySize(sequencesPerFile: number, outputDir = "./split"): Promise<SplitSummary> {
    return this.split({ mode: "by-size", sequencesPerFile, outputDir });
  }

  /**
   * Split into equal parts (convenience method)
   *
   * @param numParts - Number of output files to create
   * @param outputDir - Output directory (default: './split')
   * @returns Promise resolving to split results
   */
  async splitByParts(numParts: number, outputDir = "./split"): Promise<SplitSummary> {
    return this.split({ mode: "by-parts", numParts, outputDir });
  }

  /**
   * Split by base count (convenience method)
   *
   * Implements seqkit split2's key functionality for splitting by total
   * sequence bases rather than sequence count. Essential for genome processing
   * where you need consistent data sizes regardless of sequence count.
   *
   * @param basesPerFile - Number of bases per output file
   * @param outputDir - Output directory (default: './split')
   * @returns Promise resolving to split results
   *
   * @example
   * ```typescript
   * // Genome assembly: Split into 10MB chunks for parallel processing
   * await seqops(scaffolds).splitByLength(10_000_000);
   *
   * // Metagenomics: Process → bin → split by data size
   * await seqops(contigs)
   *   .filter({ minLength: 1000 })
   *   .sort({ by: 'length', order: 'desc' })  // Longest first
   *   .splitByLength(5_000_000, './metagenome-bins');
   *
   * // Long-read sequencing: Quality control → split for analysis
   * await seqops(nanoporeReads)
   *   .quality({ minScore: 7 })  // Nanopore quality threshold
   *   .filter({ minLength: 5000, maxLength: 100000 })
   *   .splitByLength(50_000_000, './nanopore-chunks');
   * ```
   */
  async splitByLength(basesPerFile: number, outputDir = "./split"): Promise<SplitSummary> {
    return this.split({ mode: "by-length", basesPerFile, outputDir });
  }

  /**
   * Split by sequence ID pattern (convenience method)
   *
   * Groups sequences by ID patterns for organized analysis. String patterns
   * are automatically converted to RegExp for better developer experience.
   *
   * @param pattern - String pattern or RegExp to group sequences by ID
   * @param outputDir - Output directory (default: './split')
   * @returns Promise resolving to split results
   *
   * @example
   * ```typescript
   * // Genome assembly: Split by chromosome
   * await seqops(scaffolds).splitById('chr(\\d+)'); // chr1, chr2, chr3...
   *
   * // Multi-species analysis: Group by organism
   * await seqops(sequences)
   *   .splitById('(\\w+)_gene'); // Groups: human_gene, mouse_gene, etc.
   *
   * // Transcriptome: Split by gene families
   * await seqops(transcripts)
   *   .filter({ minLength: 200 })
   *   .transform({ upperCase: true })
   *   .splitById('(HOX\\w+)_transcript', './gene-families');
   *
   * // Advanced: Use RegExp for complex patterns
   * await seqops(sequences)
   *   .splitById(/^(chr[XY]|chrM)_/, './sex-chromosomes');
   * ```
   */
  async splitById(pattern: string | RegExp, outputDir = "./split"): Promise<SplitSummary> {
    const regex = Predicate.isString(pattern) ? new RegExp(pattern) : pattern;
    return this.split({ mode: "by-id", idRegex: regex.source, outputDir });
  }

  /**
   * Split by genomic region with compile-time validation (convenience method)
   *
   * Uses advanced TypeScript template literal types to parse and validate
   * genomic regions at compile time, preventing coordinate errors.
   *
   * @param region - Genomic region string with compile-time validation
   * @param outputDir - Output directory (default: './split')
   * @returns Promise resolving to split results
   *
   * @example
   * ```typescript
   * // ✅ Type-safe region parsing - validated at compile time
   * await seqops(sequences).splitByRegion('chr1:1000-2000');
   * await seqops(sequences).splitByRegion('scaffold_1:500-1500');
   * await seqops(sequences).splitByRegion('chrX:0-1000'); // 0-based OK
   *
   * // ❌ These cause TypeScript compilation errors:
   * // await seqops(sequences).splitByRegion('chr1:2000-1000'); // end < start
   * // await seqops(sequences).splitByRegion('chr1:1000-1000'); // end = start
   * // await seqops(sequences).splitByRegion('invalid-format'); // bad format
   *
   * // 🔥 Compile-time coordinate extraction available:
   * type Coords = ExtractCoordinates<'chr1:1000-2000'>;
   * // → { chr: 'chr1'; start: 1000; end: 2000; length: 1000 }
   * ```
   */
  async splitByRegion<R extends string>(
    region: R extends ValidGenomicRegion<R> ? R : never,
    outputDir = "./split"
  ): Promise<SplitSummary> {
    return this.split({ mode: "by-region", region, outputDir });
  }

  /**
   * Calculate sequence statistics
   *
   * Terminal operation that processes all sequences to compute statistics.
   * Mirrors `seqkit stats` functionality.
   *
   * @param options - Statistics options
   * @returns Promise resolving to statistics
   *
   * @example
   * ```typescript
   * const stats = await seqops(sequences)
   *   .filter({ minLength: 100 })
   *   .stats({ detailed: true });
   * console.log(`N50: ${stats.n50}`);
   * ```
   */
  async stats(options: StatsOptions = {}): Promise<SequenceStats> {
    const calculator = new SequenceStatsCalculator();
    return calculator.calculateStats(this, options);
  }

  /**
   * Write sequences to FASTA file
   *
   * Terminal operation that writes all sequences in FASTA format.
   *
   * @param path - Output file path
   * @param options - Writer options
   * @returns Promise resolving when write is complete
   *
   * @example
   * ```typescript
   * await seqops(sequences)
   *   .transform({ reverseComplement: true })
   *   .writeFasta('output.fasta');
   * ```
   */
  async writeFasta(
    path: string,
    options: { wrapWidth?: number; compress?: boolean } = {}
  ): Promise<void> {
    const writer = new FastaWriter({
      lineWidth: options.wrapWidth ?? 80,
      compress: options.compress ?? false,
    });
    const sequences = fastaRecords(this);
    await writer.writeFile(path, sequences);
  }

  /**
   * Stream to a file, selecting gzip or Zstd by extension. Unscored sequences
   * use the repeated Phred+33 pattern `defaultQuality` (default `"I"`).
   * Missing alignment scores and incomplete score pairs are errors. A failed
   * write can leave a partial file.
   *
   * @example
   * ```ts
   * await seqops(reads).writeFastq("reads.fq.gz", { defaultQuality: "!" })
   * ```
   */
  writeFastq(path: string, options: Fastq.Options = {}) {
    return this.records
      .pipe(Fastq.fileSystemSink(path, options, "I"), Effect.provide(IOLayer), Effect.runPromise)
      .catch(rejectOrdinary);
  }

  /**
   * Consume the pipeline into an array. For large inputs prefer iteration or a writer.
   */
  collect(): Promise<T[]> {
    return this.records.pipe(Stream.runCollect, Effect.runPromise).catch(rejectOrdinary);
  }

  /**
   * Collect k-mer sequences into KmerSet with K preservation
   *
   * When the stream contains KmerSequence objects, returns KmerSet<K>
   * which enforces compile-time k-mer size matching for set operations.
   *
   * @returns Promise<KmerSet<K>> for k-mer sequences
   */
  collectSet<K extends number>(this: SeqOps<KmerSequence<K>>): Promise<KmerSet<K>>;

  /**
   * Collect generic sequences into SequenceSet
   *
   * For non-k-mer sequences, returns generic SequenceSet<T>
   * which allows flexible set operations across sequence types.
   *
   * @returns Promise<SequenceSet<T>> for generic sequences
   */
  collectSet(this: SeqOps<T, N>): Promise<SequenceSet<T>>;

  /**
   * Collect sequences into a set with automatic type discrimination
   *
   * Terminal operation that materializes the stream into a set for
   * efficient set algebra operations. Automatically returns:
   * - KmerSet<K> for k-mer sequences (K preserved)
   * - SequenceSet<T> for other sequence types
   *
   * @returns Promise resolving to appropriate set type
   *
   * @example
   * ```typescript
   * // K-mer case - returns KmerSet<21>
   * const kmerSet = await seqops(sequences)
   *   .windows(21)
   *   .collectSet();
   * // Type: KmerSet<21> - only accepts union(other: KmerSet<21>)
   *
   * // FASTA case - returns SequenceSet<FastaSequence>
   * const fastaSet = await seqops(new FastaParser().parseFile("genome.fasta"))
   *   .collectSet();
   * // Type: SequenceSet<FastaSequence>
   * ```
   */
  async collectSet(): Promise<SequenceSet<T> | KmerSet<any>> {
    const sequences = [];
    for await (const seq of this) {
      sequences.push(seq);
    }
    if (sequences.length > 0 && sequences[0] && "kmerSize" in sequences[0]) {
      return new KmerSet(sequences as unknown as KmerSequence[]);
    }
    return new SequenceSet<T>(sequences);
  }

  /**
   * Count sequences
   *
   * Terminal operation that counts sequences without loading them in memory.
   *
   * @returns Promise resolving to sequence count
   *
   * @example
   * ```typescript
   * const count = await seqops(sequences)
   *   .filter(seq => seq.length > 100)
   *   .count();
   * ```
   */
  async count(): Promise<number> {
    let count = 0;
    for await (const _seq of this) {
      count++;
    }
    return count;
  }

  /**
   * Apply side effects without consuming the stream
   *
   * Executes a function for each sequence but yields the original sequence unchanged.
   * Useful for logging, progress tracking, or other side effects that shouldn't
   * modify the sequence data.
   *
   * After calling `.enumerate()`, the index parameter becomes available.
   *
   * @param fn - Side effect function (with index after enumerate)
   * @returns Same SeqOps for continued chaining
   *
   * @example
   * ```typescript
   * // Progress logging without index
   * let count = 0;
   * seqops(sequences)
   *   .tap((seq) => {
   *     count++;
   *     if (count % 1000 === 0) console.log(`Processed ${count}`);
   *   })
   *   .filter({ minLength: 100 })
   *   .writeFasta('output.fasta');
   * ```
   *
   * @example
   * ```typescript
   * // Progress tracking with index
   * seqops(sequences)
   *   .enumerate()
   *   .tap((seq, idx) => {
   *     if (idx % 1000 === 0) console.log(`Processed ${idx}`);
   *   })
   *   .filter({ minLength: 100 });
   * ```
   *
   * @example
   * ```typescript
   * // Collect statistics without modifying stream
   * const stats = { totalLength: 0, count: 0 };
   * seqops(sequences)
   *   .tap((seq) => {
   *     stats.totalLength += seq.length;
   *     stats.count++;
   *   })
   *   .filter({ minLength: 100 })
   *   .writeFasta('filtered.fasta');
   * console.log(`Average length: ${stats.totalLength / stats.count}`);
   * ```
   *
   * @example
   * ```typescript
   * // Async side effects (e.g., logging to database)
   * seqops(sequences)
   *   .enumerate()
   *   .tap(async (seq, idx) => {
   *     await logToDatabase({ id: seq.id, position: idx });
   *   })
   *   .filter({ minLength: 100 });
   * ```
   */
  tap(
    this: SeqOps<T & { index: number }, N>,
    fn: (seq: T, index: number) => void | Promise<void>
  ): SeqOps<T, N>;
  tap(fn: (seq: T) => void | Promise<void>): SeqOps<T, N>;
  tap(
    fn: ((seq: T) => void | Promise<void>) | ((seq: T, index: number) => void | Promise<void>)
  ): SeqOps<T, N> {
    return this.select(() => tapRecords(this, fn));
  }

  /**
   * Map each sequence to multiple sequences and flatten the result
   *
   * Transforms each sequence into zero or more sequences, then flattens all results
   * into a single stream. The mapping function can return an array or an async iterable.
   *
   * After calling `.enumerate()`, the index parameter becomes available.
   *
   * @template U - Output sequence type (defaults to T for type preservation)
   * @param fn - Mapping function that returns array or async iterable (with index after enumerate)
   * @returns New SeqOps with flattened results
   *
   * @example
   * ```typescript
   * // Expand each sequence to multiple variants
   * seqops(sequences)
   *   .flatMap((seq) => [
   *     { ...seq, id: `${seq.id}_variant1`, sequence: variant1(seq.sequence) },
   *     { ...seq, id: `${seq.id}_variant2`, sequence: variant2(seq.sequence) },
   *   ])
   *   .writeFasta('variants.fasta');
   * ```
   *
   * @example
   * ```typescript
   * // Generate k-mers from each sequence
   * seqops(sequences)
   *   .flatMap((seq) => generateKmers(seq, 21))
   *   .unique({ by: 'sequence' })
   *   .writeFasta('unique_kmers.fasta');
   * ```
   *
   * @example
   * ```typescript
   * // With index - expand based on position
   * seqops(sequences)
   *   .enumerate()
   *   .flatMap((seq, idx) => {
   *     const count = idx < 10 ? 3 : 1; // More variants for first 10
   *     return Array.from({ length: count }, (_, i) => ({
   *       ...seq,
   *       id: `${seq.id}_copy${i}`,
   *     }));
   *   });
   * ```
   *
   * @example
   * ```typescript
   * // Async iterable result
   * seqops(sequences)
   *   .flatMap(async function* (seq) {
   *     for (const frame of [1, 2, 3, -1, -2, -3]) {
   *       yield translateFrame(seq, frame);
   *     }
   *   });
   * ```
   */
  flatMap<U extends AbstractSequence = T>(
    this: SeqOps<T & { index: number }, N>,
    fn: (seq: T, index: number) => U[] | AsyncIterable<U> | Promise<U[]>
  ): SeqOps<U>;
  flatMap<U extends AbstractSequence = T>(
    fn: (seq: T) => U[] | AsyncIterable<U> | Promise<U[]>
  ): SeqOps<U>;
  flatMap<U extends AbstractSequence = T>(
    fn:
      | ((seq: T) => U[] | AsyncIterable<U> | Promise<U[]>)
      | ((seq: T, index: number) => U[] | AsyncIterable<U> | Promise<U[]>)
  ): SeqOps<U> {
    return later(() => expandRecords(this, fn));
  }

  /**
   * Process each sequence with a callback (terminal operation)
   *
   * Applies a function to each sequence in the stream. This is a terminal operation
   * that consumes the stream and returns when all sequences have been processed.
   *
   * After calling `.enumerate()`, the index parameter becomes available in the callback.
   *
   * @param fn - Callback function to execute for each sequence
   * @returns Promise that resolves when all sequences have been processed
   *
   * @example
   * ```typescript
   * // Type-safe with FastqSequence
   * await seqops<FastqSequence>(reads)
   *   .forEach((seq) => {
   *     console.log(seq.quality); // ✅ TypeScript knows quality exists
   *   });
   * ```
   *
   * @example
   * ```typescript
   * // With progress tracking after enumerate
   * await seqops(sequences)
   *   .enumerate()
   *   .forEach((seq, idx) => {
   *     if (idx % 1000 === 0) console.log(`Progress: ${idx}`);
   *   });
   * ```
   *
   * @example
   * ```typescript
   * // Async callback support
   * await seqops(sequences)
   *   .forEach(async (seq) => {
   *     await writeToDatabase(seq);
   *   });
   * ```
   */
  async forEach(
    this: SeqOps<T & { index: number }, N>,
    fn: (seq: T, index: number) => void | Promise<void>
  ): Promise<void>;
  async forEach(fn: (seq: T) => void | Promise<void>): Promise<void>;
  async forEach(
    fn: ((seq: T) => void | Promise<void>) | ((seq: T, index: number) => void | Promise<void>)
  ): Promise<void> {
    for await (const seq of this) {
      if ("index" in seq && Predicate.isNumber(seq.index)) {
        await (fn as (seq: T, index: number) => void | Promise<void>)(seq, seq.index);
      } else {
        await (fn as (seq: T) => void | Promise<void>)(seq);
      }
    }
  }

  /**
   * Reduce sequences to a single value using first element as accumulator
   *
   * Terminal operation that reduces the stream to a single value by applying
   * a function that combines the accumulator with each sequence. The first
   * sequence in the stream becomes the initial accumulator value.
   *
   * Returns `undefined` if the stream is empty.
   *
   * After calling `.enumerate()`, the index parameter becomes available.
   *
   * @param fn - Reducer function that combines accumulator with each sequence
   * @returns Promise resolving to the final accumulated value, or undefined if empty
   *
   * @example
   * ```typescript
   * // Find longest sequence
   * const longest = await seqops<FastqSequence>(reads)
   *   .reduce((acc, seq) => seq.length > acc.length ? seq : acc);
   * // Type: FastqSequence | undefined ✅
   * ```
   *
   * @example
   * ```typescript
   * // With index tracking
   * const result = await seqops(sequences)
   *   .enumerate()
   *   .reduce((acc, seq, idx) => {
   *     console.log(`Comparing at index ${idx}`);
   *     return acc.length > seq.length ? acc : seq;
   *   });
   * ```
   *
   * @example
   * ```typescript
   * // Find sequence with highest GC content
   * const highestGC = await seqops(sequences)
   *   .reduce((acc, seq) => {
   *     const accGC = calculateGC(acc.sequence);
   *     const seqGC = calculateGC(seq.sequence);
   *     return seqGC > accGC ? seq : acc;
   *   });
   * ```
   */
  async reduce(
    this: SeqOps<T & { index: number }, N>,
    fn: (accumulator: T, seq: T, index: number) => T | Promise<T>
  ): Promise<T | undefined>;
  async reduce(fn: (accumulator: T, seq: T) => T | Promise<T>): Promise<T | undefined>;
  async reduce(
    fn: ((acc: T, seq: T) => T | Promise<T>) | ((acc: T, seq: T, index: number) => T | Promise<T>)
  ): Promise<T | undefined> {
    const iter = this[Symbol.asyncIterator]();
    const first = await iter.next();
    if (first.done) return undefined;
    let accumulator = first.value;
    let currentIndex = 1;
    for await (const seq of { [Symbol.asyncIterator]: () => iter }) {
      const indexToPass =
        "index" in seq && Predicate.isNumber(seq.index) ? seq.index : currentIndex++;
      accumulator = await (fn as (acc: T, seq: T, index: number) => T | Promise<T>)(
        accumulator,
        seq,
        indexToPass
      );
    }
    return accumulator;
  }

  /**
   * Fold sequences to a single value with explicit initial value
   *
   * Terminal operation that reduces the stream to a single value by applying
   * a function that combines the accumulator with each sequence. Unlike reduce(),
   * fold() requires an explicit initial value and can transform to any type.
   *
   * Never returns undefined - always returns at least the initial value.
   *
   * After calling `.enumerate()`, the index parameter becomes available.
   *
   * @param fn - Folder function that combines accumulator with each sequence
   * @param initialValue - The initial accumulator value
   * @returns Promise resolving to the final accumulated value
   *
   * @example
   * ```typescript
   * // Calculate total length
   * const totalLength = await seqops(sequences)
   *   .fold((sum, seq) => sum + seq.length, 0);
   * // Type: number ✅
   * ```
   *
   * @example
   * ```typescript
   * // Build index mapping
   * const index = await seqops<FastqSequence>(reads)
   *   .fold(
   *     (map, seq) => map.set(seq.id, seq),
   *     new Map<string, FastqSequence>(),
   *   );
   * // Type: Map<string, FastqSequence> ✅
   * ```
   *
   * @example
   * ```typescript
   * // Collect statistics with position tracking
   * const stats = await seqops(sequences)
   *   .enumerate()
   *   .fold(
   *     (acc, seq, idx) => {
   *       const gc = calculateGC(seq.sequence);
   *       return {
   *         min: Math.min(acc.min, gc),
   *         max: Math.max(acc.max, gc),
   *         sum: acc.sum + gc,
   *         count: acc.count + 1,
   *         positions: [...acc.positions, { idx, gc }],
   *       };
   *     },
   *     { min: Infinity, max: -Infinity, sum: 0, count: 0, positions: [] },
   *   );
   * ```
   */
  async fold<U>(
    this: SeqOps<T & { index: number }, N>,
    fn: (accumulator: U, seq: T, index: number) => U | Promise<U>,
    initialValue: U
  ): Promise<U>;
  async fold<U>(fn: (accumulator: U, seq: T) => U | Promise<U>, initialValue: U): Promise<U>;
  async fold<U>(
    fn:
      | ((accumulator: U, seq: T) => U | Promise<U>)
      | ((accumulator: U, seq: T, index: number) => U | Promise<U>),
    initialValue: U
  ): Promise<U> {
    let accumulator = initialValue;
    let currentIndex = 0;
    for await (const seq of this) {
      const indexToPass =
        "index" in seq && Predicate.isNumber(seq.index) ? seq.index : currentIndex++;
      accumulator = await (fn as (accumulator: U, seq: T, index: number) => U | Promise<U>)(
        accumulator,
        seq,
        indexToPass
      );
    }
    return accumulator;
  }

  /**
   * Combine two streams element-by-element with a combining function
   *
   * Zips two streams together, applying a function to each pair of elements.
   * Index parameters appear in the signature only when the corresponding stream
   * has been enumerated. Stops when either stream ends (shortest-wins behavior).
   *
   * @param other - The second stream to zip with (SeqOps or AsyncIterable)
   * @param fn - Combining function that merges elements from both streams
   * @returns New SeqOps with combined elements
   *
   * @example
   * ```typescript
   * // Neither enumerated
   * const forward = seqops<FastqSequence>("reads_R1.fastq");
   * const reverse = seqops<FastqSequence>("reads_R2.fastq");
   * forward.zipWith(reverse, (fwd, rev) => ({
   *   id: `${fwd.id}_merged`,
   *   sequence: fwd.sequence + "NNNN" + reverseComplement(rev.sequence),
   * }));
   * ```
   *
   * @example
   * ```typescript
   * // Left enumerated only
   * forward.enumerate().zipWith(reverse, (fwd, rev, idxFwd) => {
   *   if (idxFwd % 1000 === 0) console.log(`Processed ${idxFwd} pairs`);
   *   return mergePair(fwd, rev);
   * });
   * ```
   *
   * @example
   * ```typescript
   * // Both enumerated - verify alignment
   * forward.enumerate().zipWith(reverse.enumerate(), (fwd, rev, idxFwd, idxRev) => {
   *   if (idxFwd !== idxRev) throw new Error(`Alignment mismatch`);
   *   return mergePair(fwd, rev);
   * });
   * ```
   */
  zipWith<U extends AbstractSequence, V extends AbstractSequence = T>(
    this: SeqOps<T & { index: number }, N>,
    other: SeqOps<U & { index: Position }, true>,
    fn: (a: T, b: U, indexA: number, indexB: number) => V | Promise<V>
  ): SeqOps<V>;
  zipWith<U extends AbstractSequence, V extends AbstractSequence = T>(
    this: SeqOps<T & { index: number }, N>,
    other: SeqOps<U>,
    fn: (a: T, b: U, indexA: number) => V | Promise<V>
  ): SeqOps<V>;
  zipWith<U extends AbstractSequence, V extends AbstractSequence = T>(
    other: SeqOps<U & { index: Position }, true>,
    fn: (a: T, b: U, indexB: number) => V | Promise<V>
  ): SeqOps<V>;
  zipWith<U extends AbstractSequence, V extends AbstractSequence = T>(
    other: SeqOps<U>,
    fn: (a: T, b: U) => V | Promise<V>
  ): SeqOps<V>;
  zipWith<U extends AbstractSequence, V extends AbstractSequence = T>(
    this: SeqOps<T & { index: number }, N>,
    other: AsyncIterable<U>,
    fn: (a: T, b: U, indexA: number) => V | Promise<V>
  ): SeqOps<V>;
  zipWith<U extends AbstractSequence, V extends AbstractSequence = T>(
    other: AsyncIterable<U>,
    fn: (a: T, b: U) => V | Promise<V>
  ): SeqOps<V>;
  zipWith<U extends AbstractSequence, V extends AbstractSequence = T>(
    other: AsyncIterable<U>,
    fn:
      | ((a: T, b: U) => V | Promise<V>)
      | ((a: T, b: U, indexA: number) => V | Promise<V>)
      | ((a: T, b: U, indexB: number) => V | Promise<V>)
      | ((a: T, b: U, indexA: number, indexB: number) => V | Promise<V>)
  ): SeqOps<V> {
    return later(() => zipRecords(this, other, fn));
  }

  /**
   * Interleave with another stream in alternating order
   *
   * Combines two streams by alternating elements: left, right, left, right, etc.
   * Both streams must contain sequences of the same type for type safety.
   * Commonly used for Illumina paired-end reads.
   *
   * Stops when either stream ends (shortest-wins behavior).
   *
   * @param other - Stream to interleave with (SeqOps or AsyncIterable)
   * @param options - Interleaving options
   * @returns Interleaved SeqOps stream
   *
   * @example
   * // Basic interleaving
   * const forward = seqops<FastqSequence>('reads_R1.fastq');
   * const reverse = seqops<FastqSequence>('reads_R2.fastq');
   *
   * forward
   *   .interleave(reverse)
   *   .writeFastq('interleaved.fastq');
   * // Output: F1, R1, F2, R2, F3, R3, ...
   *
   * @example
   * // With ID validation for paired-end reads
   * forward
   *   .interleave(reverse, { validateIds: true })
   *   .writeFastq('interleaved.fastq');
   * // Throws error if IDs don't match
   *
   * @example
   * // Custom ID comparison (ignore /1 /2 suffix)
   * forward
   *   .interleave(reverse, {
   *     validateIds: true,
   *     idComparator: (a, b) => {
   *       const stripSuffix = (id: string) => id.replace(/\/[12]$/, '');
   *       return stripSuffix(a) === stripSuffix(b);
   *     }
   *   })
   *   .writeFastq('interleaved.fastq');
   *
   * @example
   * // Type safety - only same types can be interleaved
   * const fasta = seqops<FastaSequence>('seqs.fasta');
   * const fastq = seqops<FastqSequence>('seqs.fastq');
   *
   * fasta.interleave(fasta);  // ✅ Both FastaSequence
   * fasta.interleave(fastq);  // ❌ Type error - FastaSequence vs FastqSequence
   */
  interleave(other: SeqOps<T> | AsyncIterable<T>, options?: InterleaveOptions): SeqOps<T> {
    return later(() => new InterleaveProcessor<T>().process(this, other, options));
  }

  /**
   * Repair paired-end read ordering through buffered ID matching
   *
   * Matches paired-end reads (R1 and R2) from shuffled or out-of-order streams,
   * then outputs them in correctly interleaved order. Supports two modes:
   * - **Dual-stream**: Match reads from two separate files (R1.fastq + R2.fastq)
   * - **Single-stream**: Repair pairing within one mixed stream
   *
   * Uses hash-based buffering to handle out-of-order data, making it suitable
   * for sequences that have been sorted, filtered, or otherwise reordered after
   * initial sequencing.
   *
   * **Output Order:** Always yields R1, R2, R1, R2, R1, R2... (interleaved)
   *
   * **Memory Management:**
   * - Buffers reads until match found
   * - Default limit: 100,000 reads (configurable)
   * - Warns at 80% capacity
   * - Throws MemoryError if limit exceeded
   *
   * @param other - Second stream for dual-stream mode (R2 reads)
   * @param options - Pairing options (ID extraction, buffer limits, unpaired handling)
   * @returns Paired SeqOps stream in interleaved order
   *
   * @throws {MemoryError} When buffer size exceeds maxBufferSize
   * @throws {PairSyncError} When onUnpaired='error' and unpaired reads found
   *
   * @example
   * // Dual-stream mode: Match reads from separate R1 and R2 files
   * const r1 = seqops<FastqSequence>('sample_R1.fastq.gz');
   * const r2 = seqops<FastqSequence>('sample_R2.fastq.gz');
   *
   * r1.interleavePairs(r2).writeFastq('paired.fastq');
   * // Output: R1_001, R2_001, R1_002, R2_002, ...
   *
   * @example
   * // Single-stream mode: Repair pairing within mixed stream
   * seqops<FastqSequence>('shuffled.fastq')
   *   .interleavePairs()
   *   .writeFastq('repaired.fastq');
   * // Reads with /1 suffix → R1, /2 suffix → R2
   *
   * @example
   * // Custom ID extraction for non-standard naming
   * r1.interleavePairs(r2, {
   *   extractPairId: (id) => id.split('_')[0]  // Custom base ID
   * }).writeFastq('paired.fastq');
   *
   * @example
   * // Strict mode: error on unpaired reads
   * r1.interleavePairs(r2, {
   *   onUnpaired: 'error',     // Throw on unpaired (default: 'warn')
   *   maxBufferSize: 50000     // Smaller buffer limit
   * }).writeFastq('paired.fastq');
   *
   * @example
   * // Skip unpaired reads silently
   * seqops<FastqSequence>('mixed.fastq')
   *   .interleavePairs({ onUnpaired: 'skip' })
   *   .writeFastq('paired_only.fastq');
   *
   * @performance
   * - Best case (synchronized): O(1) memory - minimal buffering
   * - Average case (partially shuffled): O(k) where k = shuffle distance
   * - Worst case (fully shuffled): O(n) - all reads buffered
   */
  pairs(other: SeqOps<T>, options: KeepPairOptions): MixedPairSeqOps<T>;
  pairs(other: SeqOps<T>, options?: PairOptions): PairSeqOps<T>;
  pairs(other: SeqOps<T>, options: PairOptions | KeepPairOptions): MixedPairSeqOps<T>;
  pairs(options?: PairOptions): PairSeqOps<T>;
  pairs(
    otherOrOptions?: SeqOps<T> | PairOptions | KeepPairOptions,
    optionsArg?: PairOptions | KeepPairOptions
  ): PairSeqOps<T> | MixedPairSeqOps<T> {
    if (otherOrOptions instanceof SeqOps) {
      if (optionsArg?.onUnpaired === "keep") {
        return new MixedPairSeqOps(
          bridge(() => new PairStreamProcessor().processKeep(this, otherOrOptions, optionsArg))
        );
      }
      return new PairSeqOps<T>(
        bridge(() =>
          new PairStreamProcessor().process(
            { mode: "dual", source1: this, source2: otherOrOptions },
            optionsArg
          )
        )
      );
    }
    if (otherOrOptions?.onUnpaired === "keep") {
      throw new TypeError("onUnpaired: keep requires two inputs");
    }
    return new PairSeqOps<T>(
      bridge(() =>
        new PairStreamProcessor().process({ mode: "single", source: this }, otherOrOptions)
      )
    );
  }

  interleavePairs(other: SeqOps<T>, options?: PairOptions): SeqOps<T>;
  interleavePairs(options?: PairOptions): SeqOps<T>;
  interleavePairs(otherOrOptions?: SeqOps<T> | PairOptions, optionsArg?: PairOptions): SeqOps<T> {
    if (otherOrOptions instanceof SeqOps) {
      return this.pairs(otherOrOptions, optionsArg).interleave();
    }
    return this.pairs(otherOrOptions).interleave();
  }

  /**
   * Merge paired-end FASTQ reads into overlap-aware consensus reads.
   *
   * This is the convenience API for `pairs(...).merge(...)`. Options may be
   * passed in the preferred nested form, `{ pairing, merge }`, or in the flat
   * compatibility form. By default, pairs without an acceptable overlap are
   * returned as the original two reads; set `onNoOverlap` or
   * `merge.onNoOverlap` to choose `keep`, `skip`, or `error` behavior.
   */
  mergePairs(
    this: SeqOps<FastqSequence>,
    other: SeqOps<FastqSequence>,
    options?: MergePairsOptions
  ): SeqOps<FastqSequence>;
  mergePairs(this: SeqOps<FastqSequence>, options?: MergePairsOptions): SeqOps<FastqSequence>;
  mergePairs(
    this: SeqOps<FastqSequence>,
    otherOrOptions?: SeqOps<FastqSequence> | MergePairsOptions,
    optionsArg?: MergePairsOptions
  ): SeqOps<FastqSequence> {
    if (otherOrOptions instanceof SeqOps) {
      const options = splitMergePairsOptions(optionsArg);
      return this.pairs(otherOrOptions, options.pairing).merge(options.merge);
    }
    const options = splitMergePairsOptions(otherOrOptions);
    return this.pairs(options.pairing).merge(options.merge);
  }

  /**
   * Find pattern locations in sequences
   *
   * Terminal operation that finds all occurrences of patterns within sequences
   * with support for fuzzy matching, strand searching, and various output formats.
   * Mirrors `seqkit locate` functionality.
   *
   * @example
   * ```typescript
   * // Simple cases (most common)
   * const locations = seqops(sequences)
   *   .locate('ATCG')                    // Exact string match
   *   .locate(/ATG...TAA/)               // Regex pattern
   *   .locate('ATCG', 2);                // Allow 2 mismatches
   *
   * // Advanced options for complex scenarios
   * const locations = seqops(sequences).locate({
   *   pattern: 'ATCG',
   *   allowMismatches: 1,
   *   searchBothStrands: true,
   *   outputFormat: 'bed'
   * });
   *
   * for await (const location of locations) {
   *   console.log(`Found at ${location.start}-${location.end} on ${location.strand}`);
   * }
   * ```
   */
  locate(pattern: string): AsyncIterable<MotifLocation>;
  locate(pattern: RegExp): AsyncIterable<MotifLocation>;
  locate(pattern: string, mismatches: number): AsyncIterable<MotifLocation>;
  locate(pattern: RegExp, mismatches: number): AsyncIterable<MotifLocation>;
  locate(options: LocateOptions): AsyncIterable<MotifLocation>;
  locate(
    pattern: string | RegExp | LocateOptions,
    mismatches: number = 0
  ): AsyncIterable<MotifLocation> {
    const options: LocateOptions =
      !Predicate.isString(pattern) && "pattern" in pattern
        ? pattern // TypeScript knows this is LocateOptions
        : {
            pattern, // TypeScript knows this is string | RegExp
            allowMismatches: mismatches,
          }; // Simple pattern with optional mismatch count
    return bridge(() => new LocateProcessor().locate(this, options));
  }
}

export class PairSeqOps<T extends AbstractSequence> implements AsyncIterable<ReadPair<T>> {
  constructor(private readonly source: AsyncIterable<ReadPair<T>>) {}

  /** Sort FASTQ pairs. Native defaults to external sorting; WASM only sorts in memory. */
  sort(this: PairSeqOps<FastqSequence>, options?: PairSortOptions): PairSeqOps<FastqSequence> {
    return new PairSeqOps(bridge(() => completePairs(sortPairs(this.source, options))));
  }
  interleave(): SeqOps<T> {
    return later(() => interleavePairs(this.source));
  }
  merge(this: PairSeqOps<FastqSequence>, options?: FastqPairMergeOptions): SeqOps<FastqSequence> {
    return later(() => new MergePairsProcessor().process(this.source, options));
  }
  [Symbol.asyncIterator](): AsyncIterator<ReadPair<T>> {
    return this.source[Symbol.asyncIterator]();
  }
}

/** A stream that may contain an R1 or R2 orphan; merge and interleave are unavailable. */
export class MixedPairSeqOps<T extends AbstractSequence> implements AsyncIterable<
  PairWithOrphan<T>
> {
  constructor(private readonly source: AsyncIterable<PairWithOrphan<T>>) {}

  /** Sort FASTQ pairs and orphans, preserving their mate slots. */
  sort(
    this: MixedPairSeqOps<FastqSequence>,
    options?: PairSortOptions
  ): MixedPairSeqOps<FastqSequence> {
    return new MixedPairSeqOps(bridge(() => sortPairs(this.source, options)));
  }
  [Symbol.asyncIterator](): AsyncIterator<PairWithOrphan<T>> {
    return this.source[Symbol.asyncIterator]();
  }
}

// These temporary iterator crossings forward an existing numeric index, not
// a new callback position. Each traversal opens its own generator.
const hasIndex = Schema.is(Schema.Struct({ index: Schema.Number }));

async function* take<T>(source: AsyncIterable<T>, n: number) {
  let count = 0;
  for await (const record of source) {
    if (count >= n) break;
    yield record;
    count++;
  }
}

async function* compareInMemory<T>(source: AsyncIterable<T>, compare: (a: T, b: T) => number) {
  const records: T[] = [];
  for await (const record of source) records.push(record);
  yield* records.sort(compare);
}

async function* fastaRecords(
  source: AsyncIterable<AbstractSequence>
): AsyncIterable<FastaSequence> {
  for await (const { id, sequence, length, description } of source) {
    yield Predicate.isUndefined(description)
      ? { format: "fasta", id, sequence, length }
      : { format: "fasta", id, sequence, length, description };
  }
}

async function* tapRecords<T>(
  source: AsyncIterable<T>,
  fn: (record: T, ...indices: number[]) => void | Promise<void>
) {
  for await (const record of source) {
    if (hasIndex(record)) await fn(record, record.index);
    else await fn(record);
    yield record;
  }
}

async function* expandRecords<T, U>(
  source: AsyncIterable<T>,
  fn: (record: T, ...indices: number[]) => U[] | AsyncIterable<U> | Promise<U[]>
) {
  for await (const record of source) {
    const result = hasIndex(record) ? await fn(record, record.index) : await fn(record);
    yield* result;
  }
}

async function* zipRecords<T, U, V>(
  left: AsyncIterable<T>,
  right: AsyncIterable<U>,
  fn: (a: T, b: U, ...indices: number[]) => V | Promise<V>
) {
  const first = left[Symbol.asyncIterator]();
  const second = right[Symbol.asyncIterator]();
  while (true) {
    const [a, b] = await Promise.all([first.next(), second.next()]);
    if (a.done || b.done) return;
    const x = a.value;
    const y = b.value;
    if (hasIndex(x)) {
      yield hasIndex(y) ? await fn(x, y, x.index, y.index) : await fn(x, y, x.index);
    } else {
      yield hasIndex(y) ? await fn(x, y, y.index) : await fn(x, y);
    }
  }
}

async function* interleavePairs<T extends AbstractSequence>(source: AsyncIterable<ReadPair<T>>) {
  for await (const pair of source) {
    yield pair.r1;
    yield pair.r2;
  }
}

/** Start a new pipeline over an async input. Re-entry keeps records but resets the numbering policy. */
export function seqops<T extends AbstractSequence>(sequences: AsyncIterable<T>): SeqOps<T> {
  return SeqOps[enter](sequences);
}

export { AmpliconProcessor } from "./amplicon";
export { ConcatProcessor } from "./concat";
export { ConvertProcessor, type Fa2FqOptions, fa2fq, fq2fa } from "./convert";
export {
  type ExtractOptions,
  FaiBuilder,
  Faidx,
  type FaidxOptions,
  type FaidxRecord,
} from "./faidx";
export type { PairOptions } from "./pair";
export {
  MergePairsProcessor,
  type FastqPairMergeOptions,
  type MergePairsFlatOptions,
  type MergePairsOptions,
  type MergePairsPipelineOptions,
  type MergePairsValidationPreset,
} from "./merge-pairs";
export {
  type ReadPair,
  type PairWithOrphan,
  type KeepPairOptions,
  PairStreamProcessor,
} from "./pair-stream";
export type { PairSortOptions } from "@genotype-ts/core/backend/types";
export { SplitProcessor, type SplitResult, type SplitSummary } from "./split";
export { type SequenceStats, SequenceStatsCalculator, type StatsOptions } from "./stats";
export { SubseqExtractor, type SubseqOptions } from "./subseq";
export { TranslateProcessor } from "./translate";
export type {
  AlignmentFilterOptions,
  AlignmentTransformOptions,
  AmpliconOptions,
  CleanOptions,
  ConcatOptions,
  ConvertOptions,
  FilterOptions,
  GrepOptions,
  LocateOptions,
  QualityOptions,
  RenameOptions,
  ReplaceOptions,
  RmdupOptions,
  SampleOptions,
  SortOptions,
  SplitOptions,
  TransformOptions,
  TranslateOptions,
  ValidateOptions,
  WindowOptions,
} from "./types";
export { KmerSet, SequenceSet } from "./types";
export { type UniqueOptions, UniqueProcessor } from "./unique";
export { WindowsProcessor } from "./windows";

export type { Changed } from "../internal/transform";
export type { Position as InputPosition } from "../internal/enumerate";
