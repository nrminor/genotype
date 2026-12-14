/**
 * FASTQ format writer backed by the Rust engine.
 *
 * Accumulates records into batches, delegates formatting and optional
 * gzip compression to the engine's FastqWriter.
 */

import { Cause, Effect, Equal, Predicate, Schema, Stream } from "effect";
import { BackendService, FastqWriteOptions } from "@genotype-ts/core/backend/common";
import { backendRuntime } from "@genotype-ts/core/backend/service";
import type { FastqSequence } from "@genotype-ts/core/types";
import { formatFastqText } from "../../internal/fastq-record";
import { defaultBatchLimits, packWriterInput } from "../../internal/fastq-packing";

const defaultWriteOptions = FastqWriteOptions.make({ compress: false });

// A JS producer can reject with anything, even the stream's Done sentinel.
// Unwrap only our own rejections, after the stream and its finalizers settle.
class InputRejection extends Schema.TaggedError<InputRejection>()("InputRejection", {
  cause: Schema.Defect(),
}) {}

// Cause deduplication must not hash the contents of an arbitrary JS rejection.
const inputRejection = (cause: unknown) => Equal.byReference(new InputRejection({ cause }));
const isInputRejection = Schema.is(InputRejection);

function rejectOrdinaryFailure(error: unknown): never {
  throw isInputRejection(error) ? error.cause : error;
}

const acquirePull = Effect.fnUntraced(function* (source: AsyncIterable<FastqSequence>) {
  let drained = false;
  const onDrained = () => {
    drained = true;
  };
  const releaseInput = (iterator: AsyncIterator<FastqSequence>) => {
    if (drained) return Effect.void;
    // Iterator return is scoped disposal, not the writer's checked finish.
    return Effect.tryPromise({
      try: async () => iterator.return?.(),
      catch: inputRejection,
    }).pipe(Effect.orDie);
  };
  const input = yield* Effect.acquireRelease(
    Effect.try({ try: () => source[Symbol.asyncIterator](), catch: inputRejection }),
    releaseInput
  );

  const stop = new AbortController();
  const batches = packWriterInput(input, stop.signal, defaultBatchLimits, onDrained);
  // A queued return waits for the pending pull before the scope closes its source.
  const releaseBatches = () =>
    Effect.promise(() => {
      stop.abort();
      return batches.return(undefined);
    });
  yield* Effect.addFinalizer(releaseBatches);

  const next = Effect.tryPromise({ try: () => batches.next(), catch: inputRejection });
  return Effect.gen(function* () {
    const item = yield* next;
    if (!item.done) return item.value;
    if (Predicate.isNotUndefined(item.value)) return yield* Effect.fail(item.value);
    return yield* Cause.done();
  });
});

function ordinaryBatches(source: AsyncIterable<FastqSequence>) {
  return Stream.fromPull(acquirePull(source)).pipe(Stream.scoped);
}

export class FastqWriter {
  private readonly options: FastqWriteOptions;

  constructor(options?: { compress?: boolean }) {
    const compress = options?.compress;
    this.options = Predicate.isUndefined(compress) ? defaultWriteOptions : { compress };
  }

  /** Writes bounded batches. A failure can leave a partial file. */
  async writeFile(path: string, sequences: AsyncIterable<FastqSequence>): Promise<void> {
    const batches = ordinaryBatches(sequences);
    const program = BackendService.use((backend) =>
      backend.writeFastqBatches(batches, path, this.options)
    );
    return backendRuntime.runPromise(program).catch(rejectOrdinaryFailure);
  }

  /** Collects the complete encoded output in memory. */
  async toBytes(sequences: AsyncIterable<FastqSequence>): Promise<Uint8Array> {
    const batches = ordinaryBatches(sequences);
    const program = BackendService.use((backend) =>
      backend.encodeFastqBatches(batches, this.options)
    );
    return backendRuntime.runPromise(program).catch(rejectOrdinaryFailure);
  }

  formatSequence(seq: FastqSequence): string {
    return formatFastqText(seq);
  }
}
