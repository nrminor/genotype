/**
 * FASTQ format writer backed by the Rust engine.
 *
 * Accumulates records into batches, delegates formatting and optional
 * gzip compression to the engine's FastqWriter.
 */

import { Cause, Effect, Predicate, Stream } from "effect";
import {
  BackendService,
  FastqWriteOptions,
  type BackendError,
} from "@genotype-ts/core/backend/common";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { backendRuntime } from "@genotype-ts/core/backend/service";
import type { FastqSequence } from "@genotype-ts/core/types";
import { formatFastqText } from "../../internal/fastq-record";
import { defaultBatchLimits, packWriterInput } from "../../internal/fastq-packing";

const defaultWriteOptions = FastqWriteOptions.make({ compress: false });

// A JS producer can reject with anything, even the stream's Done sentinel.
// Keep the stock UnknownError wrapper until the stream has terminated.
function ordinaryFailure(error: BackendError | Cause.UnknownError) {
  return Cause.isUnknownError(error) ? error.cause : error;
}

const ordinaryBatches = Effect.fnUntraced(function* (source: AsyncIterable<FastqSequence>) {
  const stop = new AbortController();
  let drained = false;

  const closeInput = (iterator: AsyncIterator<FastqSequence>) =>
    Effect.promise(async () => {
      if (!drained) await iterator.return?.();
    });

  const open = Effect.try(() => source[Symbol.asyncIterator]());
  const input = yield* Effect.acquireRelease(open, closeInput);

  async function nextRecord(): Promise<IteratorResult<FastqSequence>> {
    const item = await input.next();
    drained = item.done === true;
    return item;
  }

  const acquire = Effect.sync(() => packWriterInput(nextRecord, stop.signal, defaultBatchLimits));
  const closeBatches = (iterator: AsyncGenerator<FastqBatch>) =>
    Effect.promise(() => {
      // Let the pending pull settle before releasing the source iterator, without pulling again.
      stop.abort();
      return iterator.return(undefined);
    });
  const batches = yield* Effect.acquireRelease(acquire, closeBatches);
  const next = Effect.tryPromise(() => batches.next());
  const pull = next.pipe(
    Effect.flatMap((item) => (item.done ? Cause.done() : Effect.succeed(item.value)))
  );
  return Stream.fromEffectRepeat(pull);
});

export class FastqWriter {
  private readonly options: FastqWriteOptions;

  constructor(options?: { compress?: boolean }) {
    const compress = options?.compress;
    this.options = Predicate.isUndefined(compress) ? defaultWriteOptions : { compress };
  }

  /** Writes bounded batches. A failure can leave a partial file. */
  async writeFile(path: string, sequences: AsyncIterable<FastqSequence>): Promise<void> {
    const batches = Stream.unwrap(ordinaryBatches(sequences));
    const program = BackendService.use((backend) =>
      backend.writeFastqBatches(batches, path, this.options)
    );
    return backendRuntime.runPromise(program.pipe(Effect.mapError(ordinaryFailure)));
  }

  /** Collects the complete encoded output in memory. */
  async toBytes(sequences: AsyncIterable<FastqSequence>): Promise<Uint8Array> {
    const batches = Stream.unwrap(ordinaryBatches(sequences));
    const program = BackendService.use((backend) =>
      backend.encodeFastqBatches(batches, this.options)
    );
    return backendRuntime.runPromise(program.pipe(Effect.mapError(ordinaryFailure)));
  }

  formatSequence(seq: FastqSequence): string {
    return formatFastqText(seq);
  }
}
