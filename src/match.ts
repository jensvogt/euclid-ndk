/**
 * How a listing's search text is matched against a name.
 *
 * Every listing that takes a `prefix` also takes a `matchType`, which says what the text is:
 *
 * ```ts
 * await session.eqs().listQueues({ prefix: "orders", matchType: CONTAINS });
 * await session.esm().listObjects(bucketErn, { prefix: "^2026/q[34]/.*\\.pdf$", matchType: REGEX });
 * ```
 *
 * The field is still called `prefix` on the wire whatever the type - the server kept the one name
 * so that every list request is built alike - and the options keep it for the same reason. Only
 * {@link REGEX} reads the text as an expression; the other three take it literally, so a search for
 * `a.b` does not also find `aXb`.
 *
 * A regular expression is MongoDB's (PCRE), unanchored: it matches anywhere in the name unless it
 * starts with `^` or ends with `$`. The server refuses one it cannot compile with HTTP 400 rather
 * than answering an empty page, which would read as "nothing matched". It is not compiled here:
 * JavaScript's `RegExp` and the server's dialect disagree at the edges, and a check that refused
 * what the server accepts would be worse than none.
 */

/** The name starts with the text - what every listing did before match types existed. */
export const PREFIX = "prefix";
/** The name ends with the text. */
export const ENDS_WITH = "endsWith";
/** The text appears anywhere in the name. */
export const CONTAINS = "contains";
/** The text is a regular expression - see the module documentation for its dialect. */
export const REGEX = "regex";

/** One of the four ways a listing's text is matched. */
export type MatchType = typeof PREFIX | typeof ENDS_WITH | typeof CONTAINS | typeof REGEX;

/** Every match type, in the order the server documents them. */
export const MATCH_TYPES: readonly MatchType[] = [PREFIX, ENDS_WITH, CONTAINS, REGEX];

/**
 * Adds `matchType` to a list request, unless it is the default.
 *
 * Left out for {@link PREFIX} rather than sent, so a request that asks for nothing new is the
 * request an older server already understood. An unknown type throws here: the server would refuse
 * it too, and a typo is cheaper to find before the round trip.
 *
 * @throws {RangeError} if `matchType` is not one of {@link MATCH_TYPES}.
 */
export function withMatch<T extends Record<string, unknown>>(payload: T, matchType: string | undefined): T {
  if (matchType === undefined || matchType === PREFIX) return payload;
  if (!(MATCH_TYPES as readonly string[]).includes(matchType)) {
    throw new RangeError(`matchType must be one of ${MATCH_TYPES.join(", ")}, not ${JSON.stringify(matchType)}`);
  }
  (payload as Record<string, unknown>).matchType = matchType;
  return payload;
}
