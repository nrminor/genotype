import { Cause, Context, Effect, Equal, Schema, Stream } from "effect";
import { BackendService } from "../backend/common";
import { backendRuntime } from "../backend/service";

// A producer can reject with any value, including Cause.Done(). Keep it opaque
// until the ordinary Promise/iterator boundary so it cannot signal stream EOF.
class InputRejection extends Schema.TaggedError<InputRejection>()("InputRejection", {
  cause: Schema.Defect(),
}) {}
const rejected = (cause: unknown) => Equal.byReference(new InputRejection({ cause }));
const isRejection = Schema.is(InputRejection);

export function rejectOrdinary(error: unknown): never {
  throw isRejection(error) ? error.cause : error;
}

// Initiate return before waiting: a pending pull may need return to unblock.
function releaseInput<A>(
  iterator: AsyncIterator<A>,
  pending: Promise<IteratorResult<A>> | undefined,
  exhausted: boolean
) {
  if (exhausted) return Effect.void;

  const close = iterator.return?.bind(iterator);
  const finish = close
    ? Effect.tryPromise({ try: () => close(), catch: rejected }).pipe(Effect.orDie)
    : Effect.void;

  if (!pending) return finish;
  const settle = Effect.tryPromise({ try: () => pending, catch: rejected });
  return finish.pipe(Effect.ensuring(Effect.exit(settle)));
}

const open = Effect.fnUntraced(function* <A>(source: AsyncIterable<A>) {
  let pending: Promise<IteratorResult<A>> | undefined;
  let exhausted = false;

  const release = (iterator: AsyncIterator<A>) => releaseInput(iterator, pending, exhausted);
  const iterator = yield* Effect.acquireRelease(
    Effect.try({ try: () => source[Symbol.asyncIterator](), catch: rejected }),
    release
  );

  const next = Effect.tryPromise({
    try: () => {
      pending = iterator.next();
      return pending;
    },
    catch: rejected,
  });

  return next.pipe(
    Effect.flatMap((item) => {
      pending = undefined;
      if (!item.done) return Effect.succeed(item.value);
      exhausted = true;
      return Cause.done();
    }),
    Stream.fromEffectRepeat
  );
});

// Recover our original chunks when an ordinary pipeline re-enters the library.
const recover = Symbol("records");
export class Source<A> implements AsyncIterable<A> {
  constructor(protected readonly records: Stream.Stream<A, Cause.YieldableError>) {}
  [recover]() {
    return this.records;
  }
  [Symbol.asyncIterator](): AsyncIterator<A> {
    const iterator = Stream.toAsyncIterable(this.records)[Symbol.asyncIterator]();
    return {
      next: () => iterator.next().catch(rejectOrdinary),
      return: () => iterator.return!().catch(rejectOrdinary),
      throw: (error) => iterator.throw!(error).catch(rejectOrdinary),
    };
  }
}

const local = Schema.is(Schema.instanceOf(Source));
export function recordsOf<A>(input: AsyncIterable<A>): Stream.Stream<A, Cause.YieldableError>;
export function recordsOf(input: AsyncIterable<unknown>) {
  return local(input) ? input[recover]() : Stream.unwrap(open(input));
}

export const defaultBackend = backendRuntime.contextEffect.pipe(
  Effect.map(Context.get(BackendService))
);
export function withDefaultBackend<A, E>(records: Stream.Stream<A, E, BackendService>) {
  return Stream.unwrap(
    Effect.map(defaultBackend, (b) => Stream.provideService(records, BackendService, b))
  );
}
