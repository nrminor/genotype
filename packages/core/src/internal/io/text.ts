import { Cause, Effect, Stream, Result } from "effect";
import { ChunkCursor } from "../chunk-cursor";

const capacity = 65_536;
const encoder = new TextEncoder();

function encodePart(text: string, offset: number, buffer: Uint8Array, used: number) {
  // Bound temporary strings without severing a surrogate pair.
  let end = Math.min(offset + capacity, text.length);
  if (end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
  const { read, written } = encoder.encodeInto(text.slice(offset, end), buffer.subarray(used));

  return { read, written };
}

export async function* batchUtf8(
  source: AsyncIterable<string>,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  let buffer = new Uint8Array(capacity);
  let used = 0;
  for await (const text of source) {
    if (signal.aborted) return;
    let offset = 0;
    while (offset < text.length) {
      const { read, written } = encodePart(text, offset, buffer, used);
      offset += read;
      used += written;
      // Always leave room for the next complete UTF-8 code point.
      if (capacity - used < 4) {
        yield buffer.subarray(0, used);
        buffer = new Uint8Array(capacity);
        used = 0;
      }
    }
  }
  // Successful EOF only; this view may retain the full 64 KiB buffer.
  if (used > 0 && !signal.aborted) yield buffer.subarray(0, used);
}

type TextCursor = { text: string; offset: number };

const nextBuffer = Effect.fnUntraced(function* <A, E, E2>(
  records: ChunkCursor<A, E>,
  cursor: TextCursor,
  format: (a: A) => Result.Result<string, E2>
) {
  if (records.done) return yield* Cause.done();
  const buffer = new Uint8Array(capacity);
  let used = 0;
  while (capacity - used >= 4) {
    if (cursor.offset === cursor.text.length) {
      if (records.empty) yield* records.refill;
      if (records.done) break;
      const line = format(records.take());
      if (Result.isFailure(line)) return yield* Effect.fail(line.failure);
      cursor.text = line.success;
      cursor.offset = 0;
    }
    const wrote = encodePart(cursor.text, cursor.offset, buffer, used);
    cursor.offset += wrote.read;
    used += wrote.written;
  }
  if (!used) return yield* Cause.done();
  return [buffer.subarray(0, used)] as const;
});

/** Retain the current record and UTF-16 cursor across output buffers. Flush only on EOF. */
export function utf8<A, E, R, E2>(
  records: Stream.Stream<A, E, R>,
  format: (a: A) => Result.Result<string, E2>
) {
  return Stream.transformPull(records, (pull) => {
    const input = new ChunkCursor(pull);
    const cursor = { text: "", offset: 0 };
    return Effect.succeed(nextBuffer(input, cursor, format));
  });
}
