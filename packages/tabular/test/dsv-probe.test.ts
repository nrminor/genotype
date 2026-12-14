import { Effect } from "effect";
import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { createStream } from "@genotype-ts/core/io/file-reader";
import { CSVParser } from "@genotype-ts/tabular/dsv";

vi.mock(import("@genotype-ts/core/io/file-reader"), async (importOriginal) => ({
  ...(await importOriginal()),
  createStream: vi.fn(),
}));

test.each([new Uint8Array(0), new TextEncoder().encode("id,sequence\n")])(
  "the disposable probe reads one chunk and awaits cancellation before opening the payload",
  async (firstChunk) => {
    const events: string[] = [];
    const sample = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          events.push("sample read");
          controller.enqueue(firstChunk);
        },
        async cancel() {
          events.push("sample cancel");
          await setImmediate();
          events.push("sample closed");
        },
      },
      { highWaterMark: 0 }
    );
    const payload = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("id,sequence\nrow,AC\n"));
        controller.close();
      },
    });
    vi.mocked(createStream)
      .mockReturnValueOnce(Effect.succeed(sample))
      .mockImplementationOnce(() => {
        events.push("payload opened");
        return Effect.succeed(payload);
      });

    const rows = [];
    for await (const row of new CSVParser().parseFile("reads.csv")) rows.push(row);

    expect(rows).toMatchObject([{ id: "row", sequence: "AC" }]);
    expect(events).toEqual(["sample read", "sample cancel", "sample closed", "payload opened"]);
  }
);
