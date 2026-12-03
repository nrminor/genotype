/**
 * SeqOps extension methods for Parquet operations
 *
 * Augments SeqOps from @genotype-ts/core with parquet read/write methods.
 * Import this module (or @genotype-ts/parquet) to make these methods
 * available on SeqOps.
 */

import { SeqOps } from "@genotype-ts/core/seqops";
import { convertRecordToSequence } from "@genotype-ts/core/constructors";
import type { AbstractSequence } from "@genotype-ts/core/types";
import "@genotype-ts/tabular/seqops-ext";
import { readParquet, type ParquetReadOptions, type ParquetRow } from "./reader";
import { type ParquetWriteOptions } from "./writer";

/**
 * Options for reading parquet files as sequences.
 */
export interface ParquetSequenceReadOptions extends ParquetReadOptions {
  /** Force output format (default: auto-detect from presence of quality column) */
  format?: "fasta" | "fastq";
  /** Quality encoding for FASTQ sequences (default: 'phred33') */
  qualityEncoding?: "phred33" | "phred64" | "solexa";
  /** AbortSignal for cancellation */
  signal?: AbortSignal;
}

/**
 * Convert a ParquetRow to an AbstractSequence.
 *
 * Requires at minimum 'id' and 'sequence' columns. If 'quality' is present,
 * produces a FastqSequence; otherwise a FastaSequence.
 */
function rowToSequence(row: ParquetRow, options?: ParquetSequenceReadOptions): AbstractSequence {
  const id = row.id;
  const sequence = row.sequence;

  if (typeof id !== "string" || typeof sequence !== "string") {
    throw new Error(
      `Parquet row missing required 'id' or 'sequence' columns (got id=${typeof id}, sequence=${typeof sequence})`
    );
  }

  const quality = typeof row.quality === "string" ? row.quality : undefined;
  const description = typeof row.description === "string" ? row.description : undefined;
  const format = options?.format ?? (quality ? "fastq" : "fasta");

  if (format === "fastq" && quality) {
    return convertRecordToSequence(
      { id, sequence, quality, ...(description !== undefined && { description }) },
      "fastq",
      options?.qualityEncoding ?? "phred33"
    );
  }

  return convertRecordToSequence(
    { id, sequence, ...(description !== undefined && { description }) },
    "fasta"
  );
}

declare module "@genotype-ts/core/seqops" {
  interface SeqOps<T extends AbstractSequence> {
    writeParquet(
      path: string,
      options?: ParquetWriteOptions & { signal?: AbortSignal }
    ): Promise<void>;
  }
}

/**
 * Read a Parquet file as a SeqOps pipeline.
 *
 * Expects the parquet file to have at minimum 'id' and 'sequence' columns. If
 * 'quality' is present, rows are converted to FASTQ records; otherwise they are
 * converted to FASTA records.
 */
export function fromParquet(
  path: string,
  options?: ParquetSequenceReadOptions
): SeqOps<AbstractSequence> {
  async function* parquetSequences(): AsyncIterable<AbstractSequence> {
    const { signal, format, qualityEncoding, ...readOptions } = options ?? {};
    for await (const row of readParquet(path, { ...readOptions, ...(signal && { signal }) })) {
      yield rowToSequence(row, {
        ...(format && { format }),
        ...(qualityEncoding && { qualityEncoding }),
      });
    }
  }

  return new SeqOps(parquetSequences());
}

(SeqOps as unknown as Record<string, unknown>).fromParquet = fromParquet;

/**
 * Instance method: write sequences to a Parquet file via toTabular().
 */
SeqOps.prototype.writeParquet = async function (
  path: string,
  options?: ParquetWriteOptions & { signal?: AbortSignal }
): Promise<void> {
  await this.toTabular({ header: false }).writeParquet(path, options);
};

export const SeqOpsParquetExt = "SeqOpsParquetExt" as const;
