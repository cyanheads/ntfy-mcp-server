/**
 * @fileoverview Finds text ntfy would rewrite before acting on it: the RFC 2047
 * encoded-words it decodes in the headers it builds from a JSON publish.
 * @module mcp-server/tools/utils/encoded-word
 */

import type { NtfyPublishRequest } from '@/services/ntfy/types.js';

/** An RFC 2047 encoded-word up to its text: `=?charset?encoding?`, read where `lastIndex` points. */
const WORD_START = /=\?([^?]*)\?(\p{ASCII})\?/uy;

/** The charsets Go's `mime.WordDecoder` reads unaided, as ntfy runs it. */
const WORD_CHARSET = /^(?:utf-8|iso-8859-1|us-ascii)$/iu;

/** Padded base64, its line breaks removed, as Go's `base64.StdEncoding` takes it. */
const WORD_BASE64 = /^(?:[a-z\d+/]{4})*(?:[a-z\d+/]{2}==|[a-z\d+/]{3}=)?$/i;

/** What Go refuses in a `q` text: all but printable ASCII, tabs, and line breaks, and an `=` before no hex pair. */
const NOT_Q_TEXT = /[^\t\n\r -~]|=(?![\da-f]{2})/i;

function isWordText(encoding: string, text: string): boolean {
  if (/b/i.test(encoding)) return WORD_BASE64.test(text.replace(/[\r\n]/g, ''));
  return /q/i.test(encoding) && !NOT_Q_TEXT.test(text);
}

/**
 * `text.indexOf(needle, from)` for calls whose `from` never moves back, with
 * `text.length` for none. Each stretch of `text` is searched once.
 */
function forwardIndexOf(text: string, needle: string): (from: number) => number {
  let found = -1;
  return (from) => {
    if (found < from) {
      const at = text.indexOf(needle, from);
      found = at === -1 ? text.length : at;
    }
    return found;
  };
}

/**
 * Where the first encoded-word ntfy decodes in `header` starts, or `-1` when it
 * reads the header as it stands. Follows Go's `mime.WordDecoder.DecodeHeader`:
 * the scan ends at a `=?` that opens no whole word, and a word in a charset Go
 * does not read has ntfy take the whole header as sent. After a word whose text
 * does not decode, Go 1.25.11, 1.26.4, and later go on behind its `?=`, and
 * earlier releases right behind its `=?`; `resume` picks the rule. Linear in
 * the header's length.
 */
function decodedWordAt(header: string, resume: 'behind end' | 'behind start'): number {
  const nextStart = forwardIndexOf(header, '=?');
  const nextEnd = forwardIndexOf(header, '?=');
  const startInText = forwardIndexOf(header, '=?');
  let first = -1;
  for (let at = nextStart(0); at < header.length; ) {
    WORD_START.lastIndex = at;
    const [start, charset = '', encoding = ''] = WORD_START.exec(header) ?? [];
    if (start === undefined) break;
    const textAt = at + start.length;
    const end = nextEnd(textAt);
    if (end === header.length) break;
    // A text holding a whole `=?` never decodes, so it is not read.
    const decodes =
      startInText(textAt) + 2 > end && isWordText(encoding, header.slice(textAt, end));
    if (decodes) {
      if (!WORD_CHARSET.test(charset)) return -1;
      if (first === -1) first = at;
    }
    at = nextStart(decodes || resume === 'behind end' ? end + 2 : at + 2);
  }
  return first;
}

/** `value` as Go's `encoding/json` reads it: a lone surrogate becomes U+FFFD. */
function wellFormed(_key: string, value: unknown): unknown {
  return typeof value === 'string' ? value.toWellFormed() : value;
}

/**
 * The strings of one button field in the order and form ntfy writes them into
 * the `X-Actions` header. Go keeps the last of two equal map keys, sorts keys by
 * their UTF-8 bytes, and escapes `&`, `<`, `>`, U+2028, and U+2029, which
 * `JSON.stringify` does not; one escape stands for all five, since only its
 * shape matters to `decodedWordAt()`.
 */
function actionFieldJson(value: unknown): string {
  const strings =
    typeof value === 'object' && value !== null
      ? [...new Map(Object.entries(value).map(([key, text]) => [key.toWellFormed(), text]))]
          .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
          .flat()
      : value;
  return JSON.stringify(strings, wellFormed).replace(/[&<>\u2028\u2029]/g, '\\u0026');
}

/**
 * The field of `request` where an encoded-word ntfy would decode starts —
 * `email`, `actions[1].label`, or `actions[0].headers` for a header's name or
 * value — or `undefined` when ntfy reads every one as sent. ntfy copies the
 * fields of a JSON publish into headers and decodes the encoded-words in each,
 * so what it acts on would differ from what was approved. An ntfy build can
 * carry either of Go's scan rules (see `decodedWordAt()`), so a word that either
 * one decodes counts. Text both leave alone, such as a word in a charset Go does
 * not read or one with no end, passes.
 *
 * The buttons travel as one header, so they are checked as one text, with a
 * comma for the plain ASCII ntfy writes between two strings. `title`, `tags`,
 * `click`, `attach`, `icon`, and `filename` are not read: no prompt shows them,
 * and none asks for a side effect. Nor is a `timezone` without `delay`, which
 * ntfy ignores.
 */
export function encodedWordField(request: NtfyPublishRequest): string | undefined {
  const { actions = [], call, delay, email, timezone } = request;
  type Part = [field: string, text: string];
  const headers: Part[][] = [
    [['email', email ?? '']],
    [['call', call ?? '']],
    [['delay', delay ?? '']],
    [['timezone', delay === undefined ? '' : (timezone ?? '')]],
    actions.flatMap((action, i) =>
      Object.entries(action)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]): Part => [`actions[${i}].${key}`, actionFieldJson(value)]),
    ),
  ];
  for (const parts of headers) {
    const header = parts.map(([, text]) => text).join(',');
    const now = decodedWordAt(header, 'behind end');
    const at = now === -1 ? decodedWordAt(header, 'behind start') : now;
    if (at === -1) continue;
    let end = 0;
    return parts.find(([, text]) => {
      end += text.length + 1;
      return at < end;
    })?.[0];
  }
  return;
}
