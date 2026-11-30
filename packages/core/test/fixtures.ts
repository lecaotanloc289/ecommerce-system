/** Deterministic canonical ULIDs for fixtures: `ulid(1)` → `01JDZZ00000000000000000001`. */
export const ulid = (n: number): string => `01JDZZ${String(n).padStart(20, '0')}`;

/** Element `i` of `items`, failing the test when it is missing (instead of a non-null assertion). */
export function nth<T>(items: readonly T[], i: number): T {
  const item = items[i];
  if (item === undefined) throw new Error(`expected an element at index ${i}`);
  return item;
}
