/**
 * Batch options for grep-style approximate matching.
 */
export interface GrepBatchOptions {
  maxEdits: number;
  caseInsensitive: boolean;
  searchBothStrands: boolean;
}

/**
 * Batch options for find-pattern operations that return positions.
 */
export interface FindPatternBatchOptions {
  maxEdits: number;
  caseInsensitive: boolean;
}

/**
 * Information about a reference sequence in an alignment file header.
 */
export interface ReferenceSequenceInfo {
  name: string;
  length: number;
}

/**
 * Struct-of-arrays batch of parsed alignment records.
 *
 * This mirrors the Rust-side AlignmentBatch but uses browser-friendly
 * typed array primitives (`Uint8Array` instead of `Buffer`).
 */
export interface AlignmentBatch {
  count: number;
  format: string;
  qnameData: Uint8Array;
  qnameOffsets: Uint32Array;
  sequenceData: Uint8Array;
  sequenceOffsets: Uint32Array;
  qualityData: Uint8Array;
  qualityOffsets: Uint32Array;
  cigarData: Uint8Array;
  cigarOffsets: Uint32Array;
  rnameData: Uint8Array;
  rnameOffsets: Uint32Array;
  flags: Uint16Array;
  positions: Int32Array;
  mappingQualities: Uint8Array;
}

/**
 * Stateful handle for reading alignment records in batches.
 *
 * The interface is async-first even though the current Node/Bun native
 * implementation resolves immediately. This keeps the shared contract
 * stable when a browser/wasm backend arrives.
 */
export interface AlignmentReaderHandle {
  readBatch(maxRecords: number): Promise<AlignmentBatch | null>;
  headerText(): Promise<string>;
  referenceSequences(): Promise<ReferenceSequenceInfo[]>;
  close(): void;
}

/**
 * A batch of parsed FASTQ records in struct-of-arrays layout.
 * Mirrors the Rust-side FastqBatch.
 */
export interface FastqBatch {
  count: number;
  nameData: Uint8Array;
  nameOffsets: Uint32Array;
  descriptionData: Uint8Array;
  descriptionOffsets: Uint32Array;
  sequenceData: Uint8Array;
  sequenceOffsets: Uint32Array;
  qualityData: Uint8Array;
  qualityOffsets: Uint32Array;
}

/**
 * A batch of parsed FASTA records in struct-of-arrays layout.
 * Mirrors the Rust-side FastaBatch.
 */
export interface FastaBatch {
  count: number;
  nameData: Uint8Array;
  nameOffsets: Uint32Array;
  descriptionData: Uint8Array;
  descriptionOffsets: Uint32Array;
  sequenceData: Uint8Array;
  sequenceOffsets: Uint32Array;
}

/**
 * Stateful handle for reading FASTA records in batches.
 */
export interface FastaReaderHandle {
  readBatch(maxRecords: number): Promise<FastaBatch | null>;
  close(): void;
}

export const spillCompressions = ["zstd", "lz4", "snappy", "none"] as const;
export type SpillCompression = (typeof spillCompressions)[number];

/** Options for the FASTA and FASTQ sequence sorter. */
export interface FastqSequenceSortOptions {
  order: "asc" | "desc";
  memoryBudget?: number | undefined;
  tempDir?: string | undefined;
  spillCompression?: SpillCompression | undefined;
  dedup?: "id" | "sequence" | "sequence-quality" | undefined;
  mode?: "memory" | "external" | undefined;
  format?: "fasta" | "fastq" | undefined;
  by?:
    | "sequence"
    | "id"
    | "length"
    | "gc"
    | "quality"
    | "sequence-illumina"
    | "sequence-paired-end"
    | "sequence-long-read"
    | undefined;
  qualityEncoding?: "phred33" | "phred64" | "solexa" | undefined;
  codec?:
    | {
        sequence?: "raw" | "two-bit-exact" | "two-bit-lossy-n";
        quality?: "raw" | "binned";
        name?: "raw" | "split" | "omitted";
      }
    | undefined;
}

/** Checked columnar transport for associated FASTQ pairs. */
export interface PairBatch {
  pairIdData: Uint8Array;
  pairIdOffsets: Uint32Array;
  r1Present: Uint8Array;
  r2Present: Uint8Array;
  r1DescriptionPresent: Uint8Array;
  r2DescriptionPresent: Uint8Array;
  r1Encoding: Uint8Array;
  r2Encoding: Uint8Array;
  r1: FastqBatch;
  r2: FastqBatch;
}

export type PairSortOptions = { readonly order?: "asc" | "desc" } & (
  | {
      readonly mode: "memory";
      readonly memoryBudget?: never;
      readonly tempDir?: never;
      readonly spillCompression?: never;
    }
  | {
      readonly mode?: "external";
      readonly memoryBudget?: number;
      readonly tempDir?: string;
      /** Compression for temporary runs. Defaults to Zstandard on native. */
      readonly spillCompression?: SpillCompression;
    }
);
/** One push/finish/read may be in flight; overlapping operations reject. Close may
 * be called during an operation and resolves after that operation releases resources. */
export interface PairedSequenceSorterHandle {
  /**
   * Columns must remain stable while this call inspects them, including inside
   * property getters. Native sorting snapshots the data before returning its
   * promise; later caller mutations do not affect the submitted batch.
   */
  pushBatch(batch: PairBatch): Promise<void>;
  finishInput(): Promise<void>;
  readBatch(maxRecords: number): Promise<PairBatch | null>;
  close(): Promise<void>;
}

/**
 * Stateful packed FASTA/FASTQ sorter. FASTA has an empty quality column.
 */
export interface FastqSequenceSorterHandle {
  pushBatch(batch: FastqBatch): Promise<void>;
  finishInput(): Promise<void>;
  readBatch(maxRecords: number): Promise<FastqBatch | null>;
  close(): Promise<void>;
}

/**
 * Stateful handle for writing FASTA records in batches.
 * Accepts the same batch layout that FastaReaderHandle produces.
 */
export interface FastaWriterHandle {
  writeBatch(batch: FastaBatch): Promise<void>;
  finish(): Promise<Uint8Array | null>;
}

// Re-exported enum/value types used by backend clients.
export type {
  SequenceMetricFlag,
  TransformOp,
  TranslateBatchOptions,
  ValidationMode,
} from "./kernel-types";
