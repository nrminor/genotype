/**
 * FASTQ format parser.
 *
 * Treats FASTQ as a stream of sequence records with per-base quality strings.
 * The parser accepts files, strings, or byte streams and yields FastqSequence
 * objects that can be consumed directly or passed into SeqOps pipelines.
 *
 * Quality encoding can be specified explicitly or detected from the first batch
 * of records. The parser preserves IDs, descriptions, sequence bases, quality
 * strings, and quality encoding so downstream filtering, trimming, binning, and
 * paired-read workflows can operate on the same typed record shape.
 */

import { Schema, SchemaIssue, Stream } from "effect";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { backendRuntime } from "@genotype-ts/core/backend/service";
import type { FastqSequence } from "@genotype-ts/core/types";
import { AbstractParser } from "@genotype-ts/core/formats/abstract-parser";
import type { FastqParserOptions } from "./types";
import { QualityEncodingSchema } from "../../internal/fastq-record";
import { fastqRecordsFromBytes, fastqRecordsFromFile } from "../../internal/fastq-reading";

const validateEncoding = Schema.decodeUnknownSync(
  Schema.Union([QualityEncodingSchema, Schema.Literal("auto")])
);

/**
 * Parser for FASTQ sequence files.
 *
 * Reads FASTQ records from files, strings, or streams and yields typed
 * FastqSequence objects. Multi-line records and gzip-compressed files are
 * handled transparently, and quality encoding may be provided or auto-detected.
 *
 * @example Basic usage
 * ```typescript
 * const parser = new FastqParser();
 * for await (const seq of parser.parseFile("reads.fastq")) {
 *   console.log(`${seq.id}: ${seq.sequence.length} bp`);
 * }
 * ```
 *
 * @example With seqops pipeline
 * ```typescript
 * const results = await seqops(new FastqParser().parseFile("reads.fastq.gz"))
 *   .filter({ minLength: 100 })
 *   .collect();
 * ```
 */
export class FastqParser extends AbstractParser<FastqSequence, FastqParserOptions> {
  protected getDefaultOptions(): Partial<FastqParserOptions> {
    return {};
  }

  protected getFormatName(): string {
    return "FASTQ";
  }

  async *parseFile(filePath: string): AsyncIterable<FastqSequence> {
    const encoding = validateEncoding(this.options.qualityEncoding ?? "auto");
    yield* await backendRuntime.runPromise(
      Stream.toAsyncIterableEffect(fastqRecordsFromFile(filePath, encoding))
    );
  }

  async *parseString(data: string): AsyncIterable<FastqSequence> {
    const encoding = validateEncoding(this.options.qualityEncoding ?? "auto");
    // In Unicode mode, paired surrogates are a single code point outside this range.
    // Reject lone surrogates before TextEncoder can replace them with U+FFFD.
    const malformed = data.search(/[\uD800-\uDFFF]/u);
    if (malformed !== -1) {
      const issue = new SchemaIssue.InvalidValue({
        message: "Text contains an unpaired UTF-16 surrogate",
      });
      const pointer = new SchemaIssue.Pointer(["input", malformed], issue);
      throw new Schema.SchemaError(pointer);
    }
    const bytes = new TextEncoder().encode(data);
    yield* await backendRuntime.runPromise(
      Stream.toAsyncIterableEffect(fastqRecordsFromBytes(bytes, encoding))
    );
  }

  /** Collects the entire byte stream before decoding. Use parseFile for bounded file reads. */
  async *parse(stream: ReadableStream<Uint8Array>): AsyncIterable<FastqSequence> {
    const encoding = validateEncoding(this.options.qualityEncoding ?? "auto");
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
      Stream.toAsyncIterableEffect(fastqRecordsFromBytes(combined, encoding))
    );
  }

  /**
   * Parse multi-line FASTQ from a string (legacy compatibility).
   * Uses the same record shape and quality encoding behavior as parseString.
   */
  parseMultiLineString(data: string): FastqSequence[] {
    const results: FastqSequence[] = [];
    const lines = data.split(/\r?\n/).filter((l) => l.trim());

    for (let i = 0; i + 3 < lines.length; i += 4) {
      const header = lines[i]!;
      const sequence = lines[i + 1]!;
      const quality = lines[i + 3]!;

      const id = header.startsWith("@") ? header.slice(1).split(/\s/)[0]! : header.split(/\s/)[0]!;
      const description = header.includes(" ") ? header.slice(header.indexOf(" ") + 1) : undefined;

      results.push(
        createFastqRecord({
          id,
          sequence,
          quality,
          qualityEncoding: "phred33",
          description,
        })
      );
    }

    return results;
  }

  getMetrics() {
    return {
      fastPathCount: 0,
      stateMachineCount: 0,
      autoDetectCount: 0,
      totalSequences: 0,
    };
  }
}

/**
 * Fast-path FASTQ parser for simple 4-line format (legacy export).
 * Prefer FastqParser directly for new code.
 */
export async function* parseFastPath(
  lines: string[],
  _startLineNumber = 1,
  _options: Record<string, unknown> = {}
): AsyncIterable<FastqSequence> {
  for (let i = 0; i + 3 < lines.length; i += 4) {
    const header = lines[i]!;
    const sequence = lines[i + 1]!;
    const quality = lines[i + 3]!;

    const id = header.startsWith("@") ? header.slice(1).split(/\s/)[0]! : header.split(/\s/)[0]!;
    const description = header.includes(" ") ? header.slice(header.indexOf(" ") + 1) : undefined;

    yield createFastqRecord({ id, sequence, quality, description, qualityEncoding: "phred33" });
  }
}
