import { Result } from "effect";
import { backendRuntime } from "../../backend/service";
import type { FastqSequence } from "../../types";
import { formatFastqText } from "../../internal/fastq-record";
import { recordsOf, rejectOrdinary } from "../../internal/ordinary";
import * as Fastq from "../../internal/write-fastq";

/** Engine-backed FASTQ output. Gzip is opt-in, independent of the filename. */
export class FastqWriter {
  private readonly options: Fastq.Compression;

  constructor(options: Fastq.Compression = {}) {
    this.options = Result.getOrThrow(Fastq.decodeCompression(options));
  }

  /** Writes bounded batches. A failure can leave a partial file. */
  writeFile(path: string, records: AsyncIterable<FastqSequence>) {
    const program = recordsOf(records).pipe(Fastq.writeFile(path, this.options));
    return backendRuntime.runPromise(program).catch(rejectOrdinary);
  }

  /** Collects the complete encoded output in memory. */
  toBytes(records: AsyncIterable<FastqSequence>) {
    const program = recordsOf(records).pipe(Fastq.toBytes(this.options));
    return backendRuntime.runPromise(program).catch(rejectOrdinary);
  }

  formatSequence(read: FastqSequence) {
    return formatFastqText(read);
  }
}
