import { type Array, Effect, Pull } from "effect";

// One per traversal. Refill only between chunks, never to look past a full
// output batch. Consumers may inspect a record before committing to take it.
export class ChunkCursor<A, E> {
  private records: ReadonlyArray<A> = [];
  private index = 0;
  private ended = false;
  readonly refill: Effect.Effect<void, E>;

  constructor(pull: Pull.Pull<Array.NonEmptyReadonlyArray<A>, E>) {
    this.refill = pull.pipe(
      Effect.map((records) => {
        this.records = records;
        this.index = 0;
      }),
      Pull.catchDone(() =>
        Effect.sync(() => {
          this.ended = true;
        })
      )
    );
  }

  get done() {
    return this.ended;
  }

  get empty() {
    return this.index === this.records.length;
  }

  peek(): A {
    return this.records[this.index]!;
  }

  take(): A {
    return this.records[this.index++]!;
  }
}
