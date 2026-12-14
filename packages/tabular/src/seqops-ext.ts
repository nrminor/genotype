/**
 * SeqOps extension methods for tabular operations
 *
 * Augments SeqOps from @genotype-ts/core with tabular write methods.
 * Import this module (or @genotype-ts/tabular) to make these methods
 * available on any SeqOps instance.
 *
 * This follows the same pattern as Rust extension traits: importing
 * the module adds methods to an existing type without modifying it.
 */

import { SeqOps } from "@genotype-ts/core/seqops";
import type { AbstractSequence } from "@genotype-ts/core/types";
import type { JSONWriteOptions } from "@genotype-ts/core/formats/json";
import { writeText } from "@genotype-ts/core/io/file-writer";
import { IOLayer } from "@genotype-ts/core/io/layers";
import { Effect } from "effect";
import { type ColumnId, type Fx2TabOptions, fx2tab, TabularOps } from "./fx2tab";

declare module "@genotype-ts/core/seqops" {
  interface SeqOps<T extends AbstractSequence> {
    toTabular<
      Columns extends readonly (ColumnId | string)[] = readonly ["id", "sequence", "length"],
    >(
      options?: Fx2TabOptions<Columns>
    ): TabularOps<Columns>;

    writeTSV(path: string, options?: Omit<Fx2TabOptions, "delimiter">): Promise<void>;
    writeCSV(path: string, options?: Omit<Fx2TabOptions, "delimiter">): Promise<void>;
    writeDSV(
      path: string,
      delimiter: string,
      options?: Omit<Fx2TabOptions, "delimiter">
    ): Promise<void>;
    writeJSON(path: string, options?: Fx2TabOptions & JSONWriteOptions): Promise<void>;
    writeJSONL(path: string, options?: Fx2TabOptions): Promise<void>;
  }
}

declare module "@genotype-ts/core/operations" {
  interface SeqOps<T extends AbstractSequence> {
    toTabular<
      Columns extends readonly (ColumnId | string)[] = readonly ["id", "sequence", "length"],
    >(
      options?: Fx2TabOptions<Columns>
    ): TabularOps<Columns>;

    writeTSV(path: string, options?: Omit<Fx2TabOptions, "delimiter">): Promise<void>;
    writeCSV(path: string, options?: Omit<Fx2TabOptions, "delimiter">): Promise<void>;
    writeDSV(
      path: string,
      delimiter: string,
      options?: Omit<Fx2TabOptions, "delimiter">
    ): Promise<void>;
    writeJSON(path: string, options?: Fx2TabOptions & JSONWriteOptions): Promise<void>;
    writeJSONL(path: string, options?: Fx2TabOptions): Promise<void>;
  }
}

async function* delimitedLines(source: AsyncIterable<AbstractSequence>, options: Fx2TabOptions) {
  for await (const row of fx2tab(source, options)) yield `${row.__raw}\n`;
}

function writeDelimited(
  path: string,
  source: AsyncIterable<AbstractSequence>,
  options: Fx2TabOptions
) {
  const lines = delimitedLines(source, options);
  return writeText(path, lines).pipe(Effect.provide(IOLayer));
}

/**
 * Named export to make extension import explicit (trait-style).
 * Importing this symbol applies SeqOps tabular methods at module load time.
 */
export const SeqOpsTabularExt = (() => {
  SeqOps.prototype.toTabular = function <
    Columns extends readonly (ColumnId | string)[] = readonly ["id", "sequence", "length"],
  >(options?: Fx2TabOptions<Columns>): TabularOps<Columns> {
    return new TabularOps(fx2tab(this, options));
  };

  SeqOps.prototype.writeTSV = async function (
    path: string,
    options: Omit<Fx2TabOptions, "delimiter"> = {}
  ): Promise<void> {
    const write = writeDelimited(path, this, { ...options, delimiter: "\t" });
    await Effect.runPromise(write);
  };

  SeqOps.prototype.writeCSV = async function (
    path: string,
    options: Omit<Fx2TabOptions, "delimiter"> = {}
  ): Promise<void> {
    const write = writeDelimited(path, this, { ...options, delimiter: "," });
    await Effect.runPromise(write);
  };

  SeqOps.prototype.writeDSV = async function (
    path: string,
    delimiter: string,
    options: Omit<Fx2TabOptions, "delimiter"> = {}
  ): Promise<void> {
    const write = writeDelimited(path, this, { ...options, delimiter });
    await Effect.runPromise(write);
  };

  SeqOps.prototype.writeJSON = async function (
    path: string,
    options?: Fx2TabOptions & JSONWriteOptions
  ): Promise<void> {
    const { pretty, includeMetadata, nullValue: jsonNullValue, ...fx2tabOptions } = options || {};
    const jsonOptions: JSONWriteOptions = {
      ...(pretty !== undefined && { pretty }),
      ...(includeMetadata !== undefined && { includeMetadata }),
      ...(jsonNullValue !== undefined && { nullValue: jsonNullValue }),
    };
    await this.toTabular({ ...fx2tabOptions, header: false }).writeJSON(path, jsonOptions);
  };

  SeqOps.prototype.writeJSONL = async function (
    path: string,
    options?: Fx2TabOptions
  ): Promise<void> {
    await this.toTabular({ ...options, header: false }).writeJSONL(path);
  };

  return "SeqOpsTabularExt" as const;
})();
