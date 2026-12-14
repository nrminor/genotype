import { Effect, FileSystem, Layer, Predicate } from "effect";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { tab2fx } from "@genotype-ts/tabular/fx2tab";

const fileEvents = new Map<string, string[]>();

vi.mock(import("@genotype-ts/core/io/layers"), async (importOriginal) => {
  const original = await importOriginal();
  const observe = Effect.map(FileSystem.FileSystem, (fs) =>
    FileSystem.make({
      ...fs,
      open: (path, options) => {
        const events = fileEvents.get(path);
        if (Predicate.isUndefined(events)) return fs.open(path, options);
        return Effect.gen(function* () {
          // Finalizers are LIFO, so this observer runs after the real platform close.
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("closed");
            })
          );
          const file = yield* fs.open(path, options);
          events.push("opened");
          return file;
        });
      },
    })
  );
  const observed = Layer.effect(FileSystem.FileSystem, observe);
  return {
    ...original,
    PlatformLayer: observed.pipe(Layer.provideMerge(original.PlatformLayer)),
    IOLayer: observed.pipe(Layer.provideMerge(original.IOLayer)),
  };
});

test("tab2fx closes all three real files in order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "genotype-dsv-scope-"));
  const path = join(dir, "reads.csv");
  const events: string[] = [];
  fileEvents.set(path, events);
  try {
    // Keep both probes well short of EOF. The payload still has to read all rows.
    const row = `row,${"AC".repeat(128)}\n`;
    await writeFile(path, `id,sequence\n${row.repeat(600)}`);
    let count = 0;
    for await (const record of tab2fx(path)) {
      expect(record.id).toBe("row");
      count++;
    }
    expect(count).toBe(600);
    expect(events).toEqual(["opened", "closed", "opened", "closed", "opened", "closed"]);
  } finally {
    fileEvents.delete(path);
    await rm(dir, { recursive: true, force: true });
  }
});
