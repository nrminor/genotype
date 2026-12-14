import { Effect, FileSystem, Sink, Stream } from "effect";

export const readBytes = (path: string) => {
  const source = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const bytes = fs.stream(path, { chunkSize: 64 * 1024 });

    return Stream.transformPull(bytes, (pull) => {
      const read = Effect.uninterruptible(pull);
      return Effect.succeed(read);
    });
  });

  return Stream.unwrap(source);
};

const openSink = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.open(path, { flag: "w", mode: 0o644 });

  const writeChunk = (bytes: Uint8Array) => Effect.uninterruptible(file.writeAll(bytes));

  return Sink.forEach(writeChunk);
});

export const writeBytes = Effect.fn("FileWriter.writeBytes")(function* <E, R>(
  path: string,
  source: Stream.Stream<Uint8Array, E, R>
) {
  const sink = Sink.unwrap(openSink(path));
  yield* Stream.run(source, sink);
});
