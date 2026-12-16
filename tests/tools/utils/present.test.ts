/**
 * @fileoverview Tests for `present()` — a value is blank exactly when ntfy
 * reads it as unset: empty, or nothing but Unicode `White_Space`, the set Go's
 * `strings.TrimSpace` removes. `String.prototype.trim()` differs from that set
 * at U+0085, which ntfy trims, and U+FEFF, which it keeps.
 * @module tests/tools/utils/present
 */

import { describe, expect, it } from 'vitest';

import { present } from '@/mcp-server/tools/utils/present.js';

describe('present', () => {
  it('reads undefined as unset', () => {
    expect(present(undefined)).toBeUndefined();
  });

  it.each([
    '',
    ' ',
    '   ',
    '\t',
    '\r\n',
    '\v\f',
    '\u0085',
    '\u00A0',
    '\u1680',
    '\u2003',
    '\u2028',
    '\u2029',
    '\u202F',
    '\u205F',
    '\u3000',
    ' \u0085\t\u3000 ',
  ])('reads the blank %j as unset', (value) => {
    expect(present(value)).toBeUndefined();
  });

  it.each(['a', ' a ', '\ta\n', '\uFEFF', '\u200B', '\u0000', '\u2060', ' \uFEFF ', '0'])(
    'returns %j unchanged',
    (value) => {
      expect(present(value)).toBe(value);
    },
  );
});
