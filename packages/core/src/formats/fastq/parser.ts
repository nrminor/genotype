import { Source, withDefaultBackend } from "../../internal/ordinary";
import * as Fastq from "../../internal/read-fastq";
import type { FastqSequence } from "../../types";
import { AbstractParser } from "../abstract-parser";
import type { FastqParserOptions } from "./types";

/**
 * Parser for FASTQ sequence files.
 *
 * Reads four-line FASTQ records from files, strings, or Web byte streams.
 * Gzip input is detected automatically. Set qualityEncoding or let the first
 * batch determine it.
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

  protected getFormatName() {
    return "FASTQ";
  }

  private settings(): Fastq.ReadOptions {
    const { qualityEncoding } = this.options;
    return qualityEncoding === undefined ? {} : { qualityEncoding };
  }

  parseFile(path: string): AsyncIterable<FastqSequence> {
    const options = this.settings();
    const reads = Fastq.readFile(path, options);
    const records = reads.pipe(withDefaultBackend);
    return new Source(records);
  }

  parseString(data: string): AsyncIterable<FastqSequence> {
    const options = this.settings();
    const reads = Fastq.readString(data, options);
    const records = reads.pipe(withDefaultBackend);
    return new Source(records);
  }

  /** Collect the Web input and release the reader lock even on failure or interruption. */
  parse(stream: ReadableStream<Uint8Array>): AsyncIterable<FastqSequence> {
    const options = this.settings();
    const reads = Fastq.readStream(stream, options);
    const records = reads.pipe(withDefaultBackend);
    return new Source(records);
  }
}
