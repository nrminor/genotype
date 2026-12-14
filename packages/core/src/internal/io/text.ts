export async function* batchUtf8(
  source: AsyncIterable<string>,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  const capacity = 65_536;
  const encoder = new TextEncoder();
  let buffer = new Uint8Array(capacity);
  let used = 0;
  for await (const text of source) {
    if (signal.aborted) return;
    let offset = 0;
    while (offset < text.length) {
      // Bound temporary strings without severing a surrogate pair.
      let end = Math.min(offset + capacity, text.length);
      if (end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
      const { read, written } = encoder.encodeInto(text.slice(offset, end), buffer.subarray(used));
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
