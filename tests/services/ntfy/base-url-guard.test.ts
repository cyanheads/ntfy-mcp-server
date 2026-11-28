/**
 * @fileoverview Tests for the `base_url` guard — the base URL rule every entry
 * point applies (`checkBaseUrl`: parses, `http:`/`https:` in any case, no
 * userinfo, no `?` or `#` anywhere in the text), its per-call rendering by the
 * always-on `assertAbsoluteHttpUrl` (naming the host at most, quoting no raw
 * value, not even the scheme), the override normalization every tool runs above
 * its consent gate, the advertised pattern (including its empty-string branch
 * for form clients), the scanners' linear time on caller-sized input,
 * reserved-range classification across IPv4 / IPv6 / IPv4-mapped forms, and the
 * opt-in host resolution check including its DNS-failure translation.
 * @module tests/services/ntfy/base-url-guard
 */

import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertAbsoluteHttpUrl,
  assertPublicHost,
  BASE_URL_PATTERN,
  checkBaseUrl,
  isReservedAddress,
  normalizeBaseOverride,
  withoutTrailingSlashes,
} from '@/services/ntfy/base-url-guard.js';

/** A probe credential: no rejection may carry either half. */
const USER = 'probeuser';
const PASSWORD = 'pwSECRET';

/** The error `fn` throws synchronously; fails the test when it returns. */
function thrownBy(fn: () => unknown): McpError {
  try {
    fn();
  } catch (err) {
    return err as McpError;
  }
  throw new Error('Expected a throw.');
}

/** What a caller and the failure log see of a rejection: its message and its data. */
const surfaced = (err: McpError) => JSON.stringify({ message: err.message, data: err.data });

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>();
  return { ...actual, lookup: vi.fn(actual.lookup) };
});
const { lookup } = await import('node:dns/promises');

/**
 * `lookup`'s declared return type is the single-address overload; the guard
 * calls it with `{ all: true }`, so the mock resolves the array form.
 */
const resolvesTo = (addresses: Array<{ address: string; family: number }>) =>
  vi
    .mocked(lookup)
    .mockResolvedValueOnce(addresses as unknown as { address: string; family: number });

describe('BASE_URL_PATTERN', () => {
  it.each(['https://ntfy.sh', 'http://ntfy.example.com:8080', 'https://ntfy.sh/', ''])(
    'accepts %j',
    (value) => {
      expect(BASE_URL_PATTERN.test(value)).toBe(true);
    },
  );

  it.each(['ntfy.sh', '/alerts', 'ftp://ntfy.sh', 'file:///etc/passwd', 'https://ntfy sh'])(
    'rejects %j',
    (value) => {
      expect(BASE_URL_PATTERN.test(value)).toBe(false);
    },
  );
});

describe('assertAbsoluteHttpUrl', () => {
  it('returns the parsed URL for an http(s) base', () => {
    expect(assertAbsoluteHttpUrl('https://ntfy.example.com').host).toBe('ntfy.example.com');
    expect(assertAbsoluteHttpUrl('http://ntfy.example.com:8080').port).toBe('8080');
  });

  it('rejects a relative value with a ValidationError', () => {
    expect(() => assertAbsoluteHttpUrl('/alerts')).toThrowError(
      expect.objectContaining({ code: JsonRpcErrorCode.ValidationError }),
    );
  });

  it.each(['ftp://ntfy.example.com', 'file:///etc/passwd', 'ntfy://alerts'])(
    'rejects the %j scheme and names it in the message',
    (value) => {
      expect(() => assertAbsoluteHttpUrl(value)).toThrow(/unsupported scheme/i);
    },
  );

  /**
   * #65: not even the scheme is quoted — a scheme-less `user:password@host`
   * parses with the username as its scheme.
   */
  it.each([
    ['a non-HTTP scheme', `ftp://${USER}:${PASSWORD}@ntfy.example.com/alerts`],
    ['a scheme-less userinfo, whose username parses as the scheme', `${USER}:${PASSWORD}@alerts`],
  ])('quotes no part of a URL with %s, not even its scheme', (_label, raw) => {
    const err = thrownBy(() => assertAbsoluteHttpUrl(raw));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: 'base_url uses an unsupported scheme; only http: and https: are accepted.',
      data: { baseUrlRejected: true, recovery: { hint: expect.stringContaining('`https://`') } },
    });
    for (const part of [USER, PASSWORD, 'alerts', 'ftp']) {
      expect(surfaced(err)).not.toContain(part);
    }
  });

  /**
   * #67: the request path is appended to the base as text, so a query or
   * fragment would capture it. A refusal names the host at most: the query can
   * hold ntfy's `auth` parameter.
   */
  it.each([
    ['a query', 'http://127.0.0.1:18080?auth=QSECRET'],
    ['a query after a path prefix', 'https://ntfy.example.com/ntfy?auth=QSECRET'],
    ['a bare `?`', 'http://127.0.0.1:18080?'],
    ['a fragment', 'HTTP://127.0.0.1:18080#QSECRET'],
    ['a bare `#`', 'https://ntfy.example.com#'],
  ])('refuses a base with %s, naming the host and nothing after it', (_label, raw) => {
    const err = thrownBy(() => assertAbsoluteHttpUrl(raw));
    const host = new URL(raw).host;
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `base_url carries a query string or fragment (? or #) for host "${host}"; a base URL may not carry either.`,
      data: {
        baseUrlRejected: true,
        recovery: { hint: expect.stringContaining('`NTFY_SERVERS`') },
      },
    });
    for (const part of ['QSECRET', 'auth=', 'ntfy?']) {
      expect(surfaced(err)).not.toContain(part);
    }
  });

  it.each([
    ['a `%3F` in the path', 'https://ntfy.example.com/a%3Fb'],
    ['an `@` in the path', 'https://ntfy.example.com/@team'],
  ])('accepts %s, which is neither a query nor userinfo', (_label, raw) => {
    expect(assertAbsoluteHttpUrl(raw).href).toBe(raw);
  });

  it.each([
    ['an IPv6 literal left open', `http://${USER}:${PASSWORD}@[::1`],
    ['an IPv4 address out of range', `http://${USER}:${PASSWORD}@256.256.256.256`],
    ['a relative path', '/alerts'],
  ])('refuses %s, a value that does not parse, quoting none of it', (_label, raw) => {
    const err = thrownBy(() => assertAbsoluteHttpUrl(raw));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/not an absolute URL/),
      data: { baseUrlRejected: true },
    });
    for (const part of [raw, USER, PASSWORD, 'alerts']) {
      expect(surfaced(err)).not.toContain(part);
    }
  });

  /** #58: credentials never travel in a base URL, in any spelling WHATWG parsing accepts. */
  it.each([
    ['a user and a password', `https://${USER}:${PASSWORD}@ntfy.example.com`],
    ['a user alone', `https://${USER}@ntfy.example.com`],
    ['a password alone', `https://:${PASSWORD}@ntfy.example.com`],
    ['a user with an empty password', `https://${USER}:@ntfy.example.com`],
    ['percent-encoded userinfo', `https://${USER}%40corp:${PASSWORD}%3A@ntfy.example.com`],
    ['an upper-case scheme', `HTTPS://${USER}:${PASSWORD}@ntfy.example.com`],
    ['a port and a path', `http://${USER}:${PASSWORD}@ntfy.example.com:8080/alerts`],
  ])('refuses userinfo with %s, naming the host and nothing else of the URL', (_label, raw) => {
    const err = thrownBy(() => assertAbsoluteHttpUrl(raw));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { baseUrlRejected: true },
    });
    expect(err.message).toContain('"ntfy.example.com');
    for (const part of [USER, PASSWORD, 'alerts']) {
      expect(surfaced(err)).not.toContain(part);
    }
  });

  it('sends the caller to the operator-registered credentials for that host', () => {
    const err = thrownBy(() =>
      assertAbsoluteHttpUrl(`https://${USER}:${PASSWORD}@ntfy.example.com`),
    );
    const hint = (err.data as { recovery: { hint: string } }).recovery.hint;
    for (const term of ['`NTFY_SERVERS`', '`authToken`', '`authUsername`', '`authPassword`']) {
      expect(hint).toContain(term);
    }
  });

  it.each(['https://@ntfy.example.com', 'https://:@ntfy.example.com'])(
    'accepts the empty userinfo of %j, which carries no credential',
    (raw) => {
      const url = assertAbsoluteHttpUrl(raw);
      expect(url.host).toBe('ntfy.example.com');
      expect(url.username).toBe('');
      expect(url.password).toBe('');
    },
  );
});

/**
 * The override every tool resolves above its consent gate (#58): a refused
 * value fails there, before a prompt can name it or a request can carry it.
 */
describe('normalizeBaseOverride', () => {
  it('reads an absent or empty value — a form client’s untouched field — as no override', () => {
    expect(normalizeBaseOverride(undefined)).toBeUndefined();
    expect(normalizeBaseOverride('')).toBeUndefined();
  });

  it('drops trailing slashes', () => {
    expect(normalizeBaseOverride('https://ntfy.example.com//')).toBe('https://ntfy.example.com');
  });

  it('refuses userinfo, scheme, query, fragment, and parse failures there, through the same guard', () => {
    for (const raw of [
      `https://${USER}:${PASSWORD}@ntfy.example.com/`,
      'ftp://ntfy.example.com',
      'http://[::1',
      // A query or fragment before a trailing slash, which the trim leaves in place.
      'http://127.0.0.1:18080/?x=1/',
      'http://127.0.0.1:18080#/',
      /**
       * A second `@` after an empty userinfo: the parser reads the first as
       * the username (`%40`) or the password, so the value carries a
       * credential. Dropping the empty userinfo before the guard reads it
       * would leave `https://@ntfy.example.com` and let it through.
       */
      'https://@@ntfy.example.com',
      'https://:@@ntfy.example.com',
    ]) {
      expect(thrownBy(() => normalizeBaseOverride(raw))).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { baseUrlRejected: true },
      });
    }
  });

  it.each([
    ['https://@ntfy.example.com/', 'https://ntfy.example.com'],
    ['HTTP://:@ntfy.example.com:8080', 'HTTP://ntfy.example.com:8080'],
    ['https:///@ntfy.example.com/', 'https://ntfy.example.com'],
    // The parser reads a backslash after a special scheme as a slash.
    ['https://\\@ntfy.example.com', 'https://ntfy.example.com'],
  ])('drops the empty userinfo of %j, so the base it returns carries no `@`', (raw, base) => {
    expect(normalizeBaseOverride(raw)).toBe(base);
    expect(new URL(base).host).toBe(new URL(raw).host);
  });

  it('keeps an `@` in the path, which is no userinfo', () => {
    expect(normalizeBaseOverride('https://ntfy.example.com/@team')).toBe(
      'https://ntfy.example.com/@team',
    );
  });

  /** The base a tool sends, renders into its `url`, and keys auth on: case, port, and host form as written. */
  it.each([
    ['http://127.0.0.1:18080/ntfy/', 'http://127.0.0.1:18080/ntfy'],
    ['https://ntfy.sh:443', 'https://ntfy.sh:443'],
    ['http://[::1]:18080/', 'http://[::1]:18080'],
    ['HTTP://127.0.0.1:18080', 'HTTP://127.0.0.1:18080'],
    ['HtTpS://ntfy.example.com', 'HtTpS://ntfy.example.com'],
    ['http://bücher.example', 'http://bücher.example'],
    ['https://ntfy.example.com/a%3Fb', 'https://ntfy.example.com/a%3Fb'],
  ])('keeps %j as %j', (raw, base) => {
    expect(normalizeBaseOverride(raw)).toBe(base);
  });
});

/**
 * The base URL rule every entry point applies (#65, #67): a per-call
 * `base_url` through `assertAbsoluteHttpUrl`, and `NTFY_BASE_URL` and each
 * `NTFY_SERVERS` `baseUrl` through the config schema.
 */
describe('checkBaseUrl', () => {
  it.each([
    'https://ntfy.sh',
    'http://127.0.0.1:18080/',
    'http://127.0.0.1:18080/ntfy',
    'http://localhost:18080',
    'https://ntfy.sh:443',
    'http://[::1]:18080',
    'HTTP://127.0.0.1:18080',
    'HtTpS://ntfy.example.com',
    'http://bücher.example',
    'https://@ntfy.example.com',
    'https://ntfy.example.com/a%3Fb',
    'https://ntfy.example.com/@team',
  ])('accepts %j, returning it parsed', (raw) => {
    const result = checkBaseUrl(raw);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.url.href).toBe(new URL(raw).href);
  });

  it.each([
    ['127.0.0.1:18080', 'not_absolute'],
    ['ntfy.example.com', 'not_absolute'],
    ['//ntfy.example.com', 'not_absolute'],
    ['/alerts', 'not_absolute'],
    ['http://[::1', 'not_absolute'],
    ['localhost:18080', 'unsupported_scheme'],
    ['ntfy.example.com:8080', 'unsupported_scheme'],
    ['admin:REDACTED@ntfy.example.com', 'unsupported_scheme'],
    ['ftp://ntfy.example.com', 'unsupported_scheme'],
    ['ws://ntfy.example.com', 'unsupported_scheme'],
    ['file:///tmp/x', 'unsupported_scheme'],
    ['mailto:a@b.c', 'unsupported_scheme'],
    ['javascript:alert(1)', 'unsupported_scheme'],
  ] as const)('refuses %j as %s, with nothing of the value in the result', (raw, fault) => {
    expect(checkBaseUrl(raw)).toStrictEqual({ ok: false, fault });
  });

  it.each([
    ['https://admin:REDACTED@ntfy.example.com', 'credentials_in_url', 'ntfy.example.com'],
    ['https://admin@ntfy.example.com:8080/ntfy', 'credentials_in_url', 'ntfy.example.com:8080'],
    ['http://127.0.0.1:18080?x=1', 'query_or_fragment', '127.0.0.1:18080'],
    ['http://127.0.0.1:18080/?x=1', 'query_or_fragment', '127.0.0.1:18080'],
    // A bare `?` or `#` parses to an empty `search` / `hash`, yet still captures the appended path.
    ['http://127.0.0.1:18080?', 'query_or_fragment', '127.0.0.1:18080'],
    ['http://127.0.0.1:18080#frag', 'query_or_fragment', '127.0.0.1:18080'],
    ['http://127.0.0.1:18080#', 'query_or_fragment', '127.0.0.1:18080'],
    ['http://127.0.0.1:18080/ntfy?x=1', 'query_or_fragment', '127.0.0.1:18080'],
    ['HTTP://127.0.0.1:18080?x=1', 'query_or_fragment', '127.0.0.1:18080'],
    ['HtTpS://ntfy.example.com#frag', 'query_or_fragment', 'ntfy.example.com'],
    // The query ends the authority, so the `@` after it is no userinfo.
    ['http://ntfy.example.com?x@evil.example', 'query_or_fragment', 'ntfy.example.com'],
  ] as const)('refuses %j as %s, naming only its host', (raw, fault, host) => {
    expect(checkBaseUrl(raw)).toStrictEqual({ ok: false, fault, host });
  });
});

describe('withoutTrailingSlashes', () => {
  it.each([
    ['', ''],
    ['/', ''],
    ['///', ''],
    ['https://ntfy.example.com', 'https://ntfy.example.com'],
    ['https://ntfy.example.com/', 'https://ntfy.example.com'],
    ['https://ntfy.example.com///', 'https://ntfy.example.com'],
    ['https://ntfy.example.com//team//', 'https://ntfy.example.com//team'],
    ['https://ntfy.example.com/team/\n', 'https://ntfy.example.com/team/\n'],
    ['https://ntfy.example.com/team/ ', 'https://ntfy.example.com/team/ '],
    ['https://ntfy.example.com\\', 'https://ntfy.example.com\\'],
    ['https://ntfy.example.com/é😀//', 'https://ntfy.example.com/é😀'],
  ])('turns %j into %j', (raw, trimmed) => {
    expect(withoutTrailingSlashes(raw)).toBe(trimmed);
  });
});

/**
 * Every scanner a caller's `base_url` meets before any request: the trim, the
 * whole override normalization (trim, WHATWG parse, empty-userinfo rewrite),
 * and the pattern every tool schema tests it against. A `base_url` has no
 * length limit.
 */
describe('base_url scanners on caller-sized input', () => {
  /** Per-call CPU budget at every size; a run past it already fails, so the remaining runs are skipped. */
  const CPU_LIMIT_MS = 20;
  /**
   * The least thread CPU a batch of calls is read over. Readings come in whole
   * microseconds, and several rows are O(1) for their scanner (the trim stops
   * at the first character that is not a slash), whose fixed-size batches read
   * as zero often enough to turn the growth ratio into `NaN` or `Infinity`.
   */
  const MIN_BATCH_MS = 1;
  const SMALL = 5_000;

  /**
   * Thread CPU milliseconds per call of `scan` on `value`: the least of three
   * batches, each doubling its call count until it reads {@link MIN_BATCH_MS}
   * or its calls average past the budget, which ends the reading at once.
   */
  function cpuMsPerCall(scan: (value: string) => unknown, value: string): number {
    let least = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      for (let calls = 1; ; calls *= 2) {
        const start = process.threadCpuUsage();
        for (let i = 0; i < calls; i++) scan(value);
        const { user, system } = process.threadCpuUsage(start);
        const batchMs = (user + system) / 1000;
        if (batchMs >= MIN_BATCH_MS || batchMs / calls > CPU_LIMIT_MS) {
          least = Math.min(least, batchMs / calls);
          break;
        }
      }
      if (least > CPU_LIMIT_MS) break;
    }
    return least;
  }

  /**
   * Shapes of `n` characters after a short prefix, each one parsing on both
   * runtimes: slashes in the path, at its end, and after the scheme (where the
   * empty-userinfo rewrite and the WHATWG parser read them), a host with no
   * break, two line-break shapes, and a digit run.
   */
  const SHAPES = [
    ['slashes through the path', (n: number) => `https://h/${'/'.repeat(n)}x`],
    ['slashes ending the path', (n: number) => `https://h${'/'.repeat(n)}`],
    [
      'slashes after the scheme, then an empty userinfo',
      (n: number) => `https://${'/'.repeat(n)}@x`,
    ],
    ['slashes after the scheme, then a host', (n: number) => `https://${'/'.repeat(n)}x`],
    ['a long host, then a space', (n: number) => `https://${'x'.repeat(n)} `],
    ['one long line ending in a break', (n: number) => `https://h/${'§1 x'.repeat(n / 4)}\ny`],
    ['line breaks throughout', (n: number) => `https://h/${'  \r\n'.repeat(n / 4)}`],
    ['one long digit run', (n: number) => `https://h/${'9'.repeat(n)}`],
  ] as const;

  /**
   * Doubles a shape from 5k to 320k characters, checking the per-call budget
   * at each size before the next and re-timing the 5k baseline beside it; the
   * full span is timed as three such pairs and the assertion is on their least
   * growth, which stays under 256 only for a scan linear in its input: about
   * 64× for one that reads it all, about 1× for one that stops early.
   */
  function expectLinear(scan: (value: string) => unknown, make: (n: number) => string): void {
    const pair = (n: number) => {
      const largeMs = cpuMsPerCall(scan, make(n));
      expect(largeMs).toBeLessThan(CPU_LIMIT_MS);
      return largeMs / cpuMsPerCall(scan, make(SMALL));
    };
    for (let n = SMALL * 2; n < SMALL * 64; n *= 2) pair(n);
    const growth = Math.min(pair(SMALL * 64), pair(SMALL * 64), pair(SMALL * 64));
    expect(growth).toBeLessThan(256);
  }

  describe.each([
    ['withoutTrailingSlashes', withoutTrailingSlashes],
    ['normalizeBaseOverride', normalizeBaseOverride],
    ['checkBaseUrl', checkBaseUrl],
    ['BASE_URL_PATTERN', (value: string) => BASE_URL_PATTERN.test(value)],
  ] as const)('%s', (_name, scan) => {
    it.each(SHAPES)('scans %s in time linear in its length', { timeout: 0 }, (_shape, make) => {
      expect(() => scan(make(SMALL))).not.toThrow();
      expectLinear(scan, make);
    });
  });

  /**
   * Bases the query-or-fragment rule refuses, so `checkBaseUrl` reads to the
   * `?` or `#`: one at the end of a long run, a long run of them, and the two
   * line-break shapes.
   */
  it.each([
    ['a `?` after a long path', (n: number) => `https://h/${'x'.repeat(n)}?`],
    ['a `#` after a long path', (n: number) => `https://h/${'x'.repeat(n)}#`],
    ['a long run of `?`', (n: number) => `https://h/${'?'.repeat(n)}`],
    ['a long run of `#`', (n: number) => `https://h/${'#'.repeat(n)}`],
    [
      'one long line ending in a break, then a `?`',
      (n: number) => `https://h/${'§1 x'.repeat(n / 4)}\n?y`,
    ],
    ['line breaks throughout, then a `#`', (n: number) => `https://h/${'  \r\n'.repeat(n / 4)}#`],
    ['a long digit run, then a `?`', (n: number) => `https://h/${'9'.repeat(n)}?`],
  ] as const)(
    'checkBaseUrl refuses %s in time linear in its length',
    { timeout: 0 },
    (_shape, make) => {
      expect(checkBaseUrl(make(SMALL))).toMatchObject({ ok: false, fault: 'query_or_fragment' });
      expectLinear(checkBaseUrl, make);
    },
  );
});

describe('isReservedAddress', () => {
  it.each([
    ['127.0.0.1', 'IPv4 loopback'],
    ['10.1.2.3', 'RFC1918 10/8'],
    ['172.16.0.1', 'RFC1918 172.16/12'],
    ['172.31.255.254', 'RFC1918 172.16/12 upper edge'],
    ['192.168.1.1', 'RFC1918 192.168/16'],
    ['169.254.169.254', 'link-local cloud metadata'],
    ['0.0.0.0', 'unspecified IPv4'],
    ['::1', 'IPv6 loopback'],
    ['::', 'unspecified IPv6'],
    ['fe80::1', 'IPv6 link-local'],
    ['fd00::1', 'IPv6 unique-local'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback, dotted form'],
    ['::ffff:7f00:1', 'IPv4-mapped loopback, hex form — what URL parsing emits'],
    ['::ffff:a9fe:a9fe', 'IPv4-mapped cloud metadata, hex form'],
    ['::ffff:192.168.0.5', 'IPv4-mapped RFC1918'],
    ['100.64.0.1', 'RFC6598 shared address space, lower edge'],
    ['100.68.34.90', 'RFC6598 — a Tailscale mesh address'],
    ['100.127.255.254', 'RFC6598 upper edge'],
  ])('blocks %s (%s)', (address) => {
    expect(isReservedAddress(address)).toBe(true);
  });

  it.each([
    ['1.1.1.1', 'public IPv4'],
    ['172.32.0.1', 'just past 172.16/12'],
    ['172.15.255.255', 'just below 172.16/12'],
    ['8.8.8.8', 'public resolver'],
    ['2606:4700:4700::1111', 'public IPv6'],
    ['::ffff:1.1.1.1', 'IPv4-mapped public address'],
    ['::ffff:808:808', 'IPv4-mapped public address, hex form'],
    ['100.63.255.255', 'just below 100.64/10'],
    ['100.128.0.1', 'just past 100.64/10'],
  ])('allows %s (%s)', (address) => {
    expect(isReservedAddress(address)).toBe(false);
  });
});

describe('assertPublicHost', () => {
  afterEach(() => {
    vi.mocked(lookup).mockClear();
  });

  it('resolves without throwing for a public address', async () => {
    await expect(assertPublicHost(new URL('https://1.1.1.1'))).resolves.toBeUndefined();
  });

  it('rejects an IPv4 loopback literal and names the address', async () => {
    await expect(assertPublicHost(new URL('http://127.0.0.1:8080'))).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('127.0.0.1'),
    });
  });

  it.each([
    ['http://2130706433', 'decimal'],
    ['http://0177.0.0.1', 'octal'],
    ['http://0x7f.0.0.1', 'hex'],
    ['http://127.1', 'two-part short form'],
    ['http://127.0.0.1.', 'trailing dot'],
    ['http://[::ffff:127.0.0.1]', 'IPv4-mapped literal'],
    ['http://0', 'unspecified shorthand'],
  ])('rejects %j (%s), which URL parsing normalizes into reserved space', async (raw) => {
    await expect(assertPublicHost(assertAbsoluteHttpUrl(raw))).rejects.toThrow(/non-public/i);
  });

  it('never resolves a host hidden behind a public-looking userinfo: the credentials refusal comes first', () => {
    const err = thrownBy(() => assertAbsoluteHttpUrl('http://user@public.example@127.0.0.1'));
    expect(err.message).toContain('credentials');
    expect(err.message).toContain('"127.0.0.1"');
    expect(err.message).not.toContain('public.example');
    expect(vi.mocked(lookup)).not.toHaveBeenCalled();
  });

  it('strips the brackets from an IPv6 literal before resolving', async () => {
    await expect(assertPublicHost(new URL('http://[::1]:8080'))).rejects.toThrow(/non-public/i);
    expect(vi.mocked(lookup).mock.calls[0]?.[0]).toBe('::1');
  });

  it('rejects when any resolved address is reserved, not just the first', async () => {
    resolvesTo([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.7', family: 4 },
    ]);
    await expect(assertPublicHost(new URL('https://split-horizon.example.com'))).rejects.toThrow(
      /10\.0\.0\.7/,
    );
  });

  it('allows a host whose every resolved address is public', async () => {
    resolvesTo([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
    await expect(
      assertPublicHost(new URL('https://dual-stack.example.com')),
    ).resolves.toBeUndefined();
  });

  it('translates a resolution failure into ServiceUnavailable', async () => {
    vi.mocked(lookup).mockRejectedValueOnce(
      Object.assign(new Error('getaddrinfo ENOTFOUND nope.invalid'), { code: 'ENOTFOUND' }),
    );
    await expect(assertPublicHost(new URL('https://nope.invalid'))).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: expect.stringContaining('nope.invalid'),
    });
  });
});
