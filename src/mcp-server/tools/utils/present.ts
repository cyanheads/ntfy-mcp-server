/**
 * @fileoverview The one test for a blank value, shared by every tool input that
 * reads a blank as unset. A form client sends `""` for a field it left
 * untouched, and ntfy trims most fields with Go's `strings.TrimSpace`.
 * @module mcp-server/tools/utils/present
 */

/**
 * Any character `strings.TrimSpace` keeps. `String.prototype.trim()` is not the
 * same set: it keeps U+0085, which ntfy trims, and drops U+FEFF, which ntfy keeps.
 */
const NON_BLANK = /\P{White_Space}/u;

/** `value` unchanged, or `undefined` when it is empty or nothing but whitespace ntfy trims. */
export function present(value: string | undefined): string | undefined {
  return value !== undefined && NON_BLANK.test(value) ? value : undefined;
}
