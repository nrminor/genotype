import { Brand, Stream } from "effect";
import type { AbstractSequence } from "../types";

export type Position = Brand.Branded<number, "InputPosition">;
const position = Brand.nominal<Position>();
export type Indexed<A extends AbstractSequence> = A extends AbstractSequence
  ? Omit<A, "index"> & { readonly index: Position }
  : never;

function indexed<A extends AbstractSequence>(read: A, local: number): Indexed<A>;
function indexed(read: AbstractSequence, local: number) {
  return { ...read, index: position(local) };
}

/** Attach the position at this point in the Stream, starting at zero per traversal. */
export function enumerate<A extends AbstractSequence, E, R>(
  records: Stream.Stream<A, E, R>
): Stream.Stream<Indexed<A>, E, R> {
  return records.pipe(Stream.map(indexed<A>));
}
