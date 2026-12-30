/**
 * BAM/SAM alignment parser.
 *
 * Treats BAM and SAM as input formats that produce AlignmentRecord
 * objects — the same way FASTAParser and FASTQParser produce
 * FastaSequence and FastqSequence objects. Format detection is
 * automatic (BGZF magic bytes for BAM, text otherwise for SAM).
 *
 * Each yielded record preserves the read name, stored sequence, optional quality string,
 * flag, reference name, 1-based position, mapping quality, and CIGAR string.
 * AlignmentRecord also conforms to AbstractSequence, so mapped reads can flow
 * through the same SeqOps pipelines as FASTA and FASTQ records when that makes
 * sense.
 */

import { Effect, Option, Stream } from "effect";
import { GenotypeString } from "@genotype-ts/core/genotype-string";
import type { AlignmentBatch, AlignmentReaderHandle } from "@genotype-ts/core/backend";
import { BackendService, backendRuntime } from "@genotype-ts/core/backend/service";
import { BamError } from "@genotype-ts/core/errors";
import type { AlignmentRecord, ParserOptions } from "@genotype-ts/core/types";
import { AbstractParser } from "./abstract-parser";

const DEFAULT_BATCH_SIZE = 4096;
const utf8_decoder = new TextDecoder();

/**
 * Build an Effect-managed stream of AlignmentRecords from a scoped reader.
 *
 * The reader is acquired via acquireRelease so its close() finalizer is
 * guaranteed to run when the stream finishes, whether by exhaustion,
 * early termination, or error. The stream pulls batches from the native
 * reader and flattens them into individual records.
 */
function alignmentRecords<E>(
  acquire: Effect.Effect<AlignmentReaderHandle, E, BackendService>
): Stream.Stream<AlignmentRecord, E | BamError, BackendService> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const reader = yield* Effect.acquireRelease(acquire, (r) => Effect.sync(() => r.close()));

      return Stream.paginate(0 as number, (recordIndex) =>
        Effect.tryPromise({
          try: async () => {
            const batch = await reader.readBatch(DEFAULT_BATCH_SIZE);
            if (batch === null) {
              return [[], Option.none<number>()] as const;
            }
            const records = [...unpackBatch(batch, recordIndex)];
            return [records, Option.some(recordIndex + records.length)] as const;
          },
          catch: (e) =>
            new BamError(
              `Failed to read alignment batch: ${e instanceof Error ? e.message : String(e)}`
            ),
        })
      );
    })
  );
}

/**
 * Report an unavailable backend as BamError; propagate other acquisition errors.
 */
function acquireReaderFromPath(filePath: string) {
  return BackendService.use((b) => b.createAlignmentReaderFromPath(filePath)).pipe(
    Effect.catchTag("BackendUnavailableError", (e) =>
      Effect.fail(new BamError(`BAM/SAM parsing requires a native or wasm backend: ${e.message}`))
    )
  );
}

/**
 * Report an unavailable backend as BamError; propagate other acquisition errors.
 */
function acquireReaderFromBytes(bytes: Uint8Array) {
  return BackendService.use((b) => b.createAlignmentReaderFromBytes(bytes)).pipe(
    Effect.catchTag("BackendUnavailableError", (e) =>
      Effect.fail(new BamError(`BAM/SAM parsing requires a native or wasm backend: ${e.message}`))
    )
  );
}

/**
 * Parser for BAM and SAM alignment files.
 *
 * Reads BAM or SAM alignment records as typed AlignmentRecord objects. Format
 * detection is automatic. BAM/SAM parsing currently requires an available native
 * or WASM backend.
 *
 * @example Basic usage
 * ```typescript
 * const parser = new AlignmentParser();
 * for await (const record of parser.parseFile("alignments.bam")) {
 *   console.log(`${record.id} -> ${record.referenceSequence}:${record.position}`);
 * }
 * ```
 *
 * @example With seqops pipeline
 * ```typescript
 * const results = await seqops(new AlignmentParser().parseFile("reads.bam"))
 *   .filter({ minLength: 100 })
 *   .unique({ by: "sequence" })
 *   .collect();
 * ```
 */
export class AlignmentParser extends AbstractParser<AlignmentRecord> {
  protected getDefaultOptions(): Partial<ParserOptions> {
    return {};
  }

  protected getFormatName(): string {
    return "BAM/SAM";
  }

  async *parseFile(filePath: string): AsyncIterable<AlignmentRecord> {
    yield* await backendRuntime.runPromise(
      Stream.toAsyncIterableEffect(alignmentRecords(acquireReaderFromPath(filePath)))
    );
  }

  async *parseString(data: string): AsyncIterable<AlignmentRecord> {
    const bytes = new TextEncoder().encode(data);
    yield* await backendRuntime.runPromise(
      Stream.toAsyncIterableEffect(alignmentRecords(acquireReaderFromBytes(bytes)))
    );
  }

  async *parse(stream: ReadableStream<Uint8Array>): AsyncIterable<AlignmentRecord> {
    const chunks: Uint8Array[] = [];
    const streamReader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await streamReader.read();
        if (done) break;
        chunks.push(value);
      }
    } finally {
      streamReader.releaseLock();
    }

    const totalLength = chunks.reduce((sum, c) => sum + c.length, 0);
    const combined = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }

    yield* await backendRuntime.runPromise(
      Stream.toAsyncIterableEffect(alignmentRecords(acquireReaderFromBytes(combined)))
    );
  }
}

function* unpackBatch(batch: AlignmentBatch, startIndex: number): Iterable<AlignmentRecord> {
  const { format } = batch;
  if (format !== "sam" && format !== "bam") throw new BamError(`Invalid format: ${format}`);
  const { qnameData, sequenceData, qualityData, cigarData, rnameData } = batch;

  for (let i = 0; i < batch.count; i++) {
    const seqStart = batch.sequenceOffsets[i]!;
    const seqEnd = batch.sequenceOffsets[i + 1]!;
    const qualStart = batch.qualityOffsets[i]!;
    const qualEnd = batch.qualityOffsets[i + 1]!;
    const qnameStart = batch.qnameOffsets[i]!;
    const qnameEnd = batch.qnameOffsets[i + 1]!;
    const cigarStart = batch.cigarOffsets[i]!;
    const cigarEnd = batch.cigarOffsets[i + 1]!;
    const rnameStart = batch.rnameOffsets[i]!;
    const rnameEnd = batch.rnameOffsets[i + 1]!;

    const sequence = GenotypeString.fromBytes(sequenceData.subarray(seqStart, seqEnd));

    const fields = {
      id: utf8_decoder.decode(qnameData.subarray(qnameStart, qnameEnd)),
      sequence,
      length: seqEnd - seqStart,
      lineNumber: startIndex + i,
      format,
      flag: batch.flags[i]!,
      referenceSequence: utf8_decoder.decode(rnameData.subarray(rnameStart, rnameEnd)),
      position: batch.positions[i]!,
      mappingQuality: batch.mappingQualities[i]!,
      cigar: utf8_decoder.decode(cigarData.subarray(cigarStart, cigarEnd)),
    } as const;
    if (qualEnd === qualStart) {
      yield fields;
    } else {
      if (qualEnd - qualStart !== sequence.length) throw new BamError("QUAL must match SEQ");
      yield {
        ...fields,
        quality: GenotypeString.fromBytes(qualityData.subarray(qualStart, qualEnd)),
        qualityEncoding: "phred33",
      };
    }
  }
}
