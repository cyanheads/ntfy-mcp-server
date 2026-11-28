/**
 * @fileoverview Tests for server-config — covers both env-var shapes:
 * (1) NTFY_SERVERS JSON registry, (2) single-server shorthand. Validates
 * mutual exclusion of token vs basic auth, the stored form of each base (trailing
 * slashes, surrounding whitespace, and a tab, CR, or LF dropped; case, port, and
 * host form as written), the startup refusal of a base URL that does not parse,
 * is not `http(s)`, carries credentials, or carries a query or fragment (and
 * the duplicate-base check) with no part of the value in the banner, an empty
 * userinfo read as none, the
 * precedence of NTFY_SERVERS over the shorthand vars when both are set, the
 * deprecated NTFY_API_KEY alias, defaultTopic / numeric-coercion validation,
 * the NTFY_BLOCK_PRIVATE_HOSTS and NTFY_CLAMP_LIMITS boolean flags, blank / whitespace / whole-value
 * `${…}` placeholder values reading as unset, and the memoization behavior of
 * `getServerConfig` / `resetServerConfig`. Also covers NTFY_ENABLE_EMOJI_TAGS:
 * validated with the rest of the config, and read on its own by
 * `isEmojiTagsEnabled`, which takes an unrecognized value as off.
 * @module tests/config/server-config
 */

import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getServerConfig, isEmojiTagsEnabled, resetServerConfig } from '@/config/server-config.js';

/** A probe credential: no startup banner may carry either half. */
const USER = 'probeuser';
const PASSWORD = 'pwSECRET';
const SECRET_PATTERN = new RegExp(`${USER}|${PASSWORD}`);

/** The banner line for each base URL refusal — fixed text, so it quotes nothing of the value. */
const NOT_ABSOLUTE =
  'The URL does not parse as an absolute URL; write it as `http://` or `https://` followed by the host.';
const NOT_HTTP =
  'The URL does not use the `http://` or `https://` scheme; write it as `http://` or `https://` followed by the host.';
const QUERY_OR_FRAGMENT_SINGLE =
  'The URL carries a query string or fragment (? or #); remove it from the URL, keeping any path prefix. Credentials go in NTFY_AUTH_USERNAME + NTFY_AUTH_PASSWORD, or NTFY_AUTH_TOKEN, never in the URL.';
const QUERY_OR_FRAGMENT_REGISTRY =
  "The URL carries a query string or fragment (? or #); remove it from the URL, keeping any path prefix. Credentials go in this entry's `authUsername` + `authPassword`, or `authToken`, never in the URL.";

/** The `ConfigurationError` the next `getServerConfig()` fails with. */
function configError(): McpError {
  try {
    getServerConfig();
  } catch (err) {
    expect(err).toMatchObject({ code: JsonRpcErrorCode.ConfigurationError });
    return err as McpError;
  }
  throw new Error('Expected getServerConfig() to fail.');
}

const KEYS = [
  'NTFY_SERVERS',
  'NTFY_BASE_URL',
  'NTFY_DEFAULT_TOPIC',
  'NTFY_AUTH_TOKEN',
  'NTFY_API_KEY',
  'NTFY_AUTH_USERNAME',
  'NTFY_AUTH_PASSWORD',
  'NTFY_REQUEST_TIMEOUT_MS',
  'NTFY_MAX_RETRIES',
  'NTFY_BLOCK_PRIVATE_HOSTS',
  'NTFY_CLAMP_LIMITS',
  'NTFY_ENABLE_EMOJI_TAGS',
] as const;

describe('getServerConfig', () => {
  beforeEach(() => {
    resetServerConfig();
    for (const k of KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
    resetServerConfig();
    vi.restoreAllMocks();
  });

  describe('single-server shorthand', () => {
    it('defaults to a single ntfy.sh server with no env vars set', () => {
      const cfg = getServerConfig();
      expect(cfg.servers).toHaveLength(1);
      expect(cfg.servers[0]?.baseUrl).toBe('https://ntfy.sh');
      expect(cfg.requestTimeoutMs).toBe(15_000);
      expect(cfg.maxRetries).toBe(3);
    });

    it('strips a trailing slash from the base URL', () => {
      process.env.NTFY_BASE_URL = 'https://ntfy.example.com/';
      const cfg = getServerConfig();
      expect(cfg.servers[0]?.baseUrl).toBe('https://ntfy.example.com');
    });

    it('rejects mixing bearer and basic auth', () => {
      process.env.NTFY_AUTH_TOKEN = 'tk_abc';
      process.env.NTFY_AUTH_USERNAME = 'user';
      process.env.NTFY_AUTH_PASSWORD = 'pass';
      expect(() => getServerConfig()).toThrow(/mutually exclusive/i);
    });

    it('rejects partial basic auth', () => {
      process.env.NTFY_AUTH_USERNAME = 'user';
      expect(() => getServerConfig()).toThrow(/Basic auth requires both/i);
    });

    it('accepts a bearer token alone', () => {
      process.env.NTFY_AUTH_TOKEN = 'tk_abc';
      const cfg = getServerConfig();
      expect(cfg.servers[0]?.authToken).toBe('tk_abc');
      expect(cfg.servers[0]?.authUsername).toBeUndefined();
    });

    it('accepts paired basic auth', () => {
      process.env.NTFY_AUTH_USERNAME = 'user';
      process.env.NTFY_AUTH_PASSWORD = 'pass';
      const cfg = getServerConfig();
      expect(cfg.servers[0]?.authUsername).toBe('user');
      expect(cfg.servers[0]?.authPassword).toBe('pass');
    });

    /** #58: credentials belong in the auth variables, never in the URL. */
    it.each([
      ['a user and a password', `https://${USER}:${PASSWORD}@ntfy.example.com`],
      ['a user alone', `https://${USER}@ntfy.example.com/`],
      ['a password alone', `https://:${PASSWORD}@ntfy.example.com`],
      ['percent-encoded userinfo', `HTTPS://${USER}%40corp:${PASSWORD}@ntfy.example.com`],
    ])(
      'fails startup on NTFY_BASE_URL with %s, naming the auth variables and no credential',
      (_label, value) => {
        process.env.NTFY_BASE_URL = value;
        const err = configError();
        expect(err.message).toContain('NTFY_BASE_URL (servers.0.baseUrl)');
        for (const name of ['NTFY_AUTH_USERNAME', 'NTFY_AUTH_PASSWORD', 'NTFY_AUTH_TOKEN']) {
          expect(err.message).toContain(name);
        }
        expect(JSON.stringify({ message: err.message, data: err.data })).not.toMatch(
          SECRET_PATTERN,
        );
      },
    );

    it('fails startup on an NTFY_BASE_URL that does not parse, quoting none of it', () => {
      process.env.NTFY_BASE_URL = `http://${USER}:${PASSWORD}@[::1`;
      const err = configError();
      expect(err.message).toContain('NTFY_BASE_URL (servers.0.baseUrl)');
      expect(err.message).not.toMatch(SECRET_PATTERN);
    });

    it('reads an empty userinfo as none, so the stored base carries no `@`', () => {
      process.env.NTFY_BASE_URL = 'https://@ntfy.example.com/';
      expect(getServerConfig().servers[0]?.baseUrl).toBe('https://ntfy.example.com');
    });

    /** The base every request, `url`, and auth lookup is built from: case, port, and host form as written. */
    it.each([
      ['http://127.0.0.1:18080/', 'http://127.0.0.1:18080'],
      ['http://127.0.0.1:18080/ntfy', 'http://127.0.0.1:18080/ntfy'],
      ['http://127.0.0.1:18080/ntfy/', 'http://127.0.0.1:18080/ntfy'],
      ['http://localhost:18080', 'http://localhost:18080'],
      ['https://ntfy.sh:443', 'https://ntfy.sh:443'],
      ['http://[::1]:18080', 'http://[::1]:18080'],
      ['HTTP://127.0.0.1:18080', 'HTTP://127.0.0.1:18080'],
      ['HtTpS://ntfy.example.com', 'HtTpS://ntfy.example.com'],
      ['http://bücher.example', 'http://bücher.example'],
      ['https://ntfy.example.com/a%3Fb', 'https://ntfy.example.com/a%3Fb'],
      ['https://ntfy.example.com/@team', 'https://ntfy.example.com/@team'],
      // Surrounding whitespace is trimmed, and a tab, CR, or LF — which the URL parser ignores — dropped.
      ['  https://ntfy.example.com/ \n', 'https://ntfy.example.com'],
      ['https://ntfy.exa\tmple.com/team\r\n/', 'https://ntfy.example.com/team'],
    ])('stores NTFY_BASE_URL %j as %j', (value, stored) => {
      process.env.NTFY_BASE_URL = value;
      expect(getServerConfig().servers[0]?.baseUrl).toBe(stored);
    });

    /**
     * #65: one with no scheme parses with its host — or, for
     * `admin:REDACTED@host`, its username — as the scheme, so the banner quotes
     * none of it, scheme included.
     */
    it.each([
      'localhost:18080',
      'ntfy.example.com:8080',
      'admin:REDACTED@ntfy.example.com',
      'ftp://ntfy.example.com',
      'ws://ntfy.example.com',
      'file:///tmp/x',
      'mailto:a@b.c',
    ])('fails startup on the non-http(s) NTFY_BASE_URL %j, quoting no part of it', (value) => {
      process.env.NTFY_BASE_URL = value;
      expect(configError().message).toBe(
        `Server config validation failed:\n  - NTFY_BASE_URL (servers.0.baseUrl): ${NOT_HTTP}`,
      );
    });

    /**
     * #67: every request path is appended to the base as text, which a query
     * or fragment would capture; the query can hold ntfy's `auth` parameter.
     */
    it.each([
      'http://127.0.0.1:18080?auth=QSECRET',
      'http://127.0.0.1:18080/?x=1',
      'http://127.0.0.1:18080?',
      'http://127.0.0.1:18080#frag',
      'http://127.0.0.1:18080#',
      'http://127.0.0.1:18080/ntfy?x=1',
      'HTTPS://ntfy.example.com?x=1',
    ])('fails startup on the NTFY_BASE_URL %j, quoting no part of it', (value) => {
      process.env.NTFY_BASE_URL = value;
      expect(configError().message).toBe(
        `Server config validation failed:\n  - NTFY_BASE_URL (servers.0.baseUrl): ${QUERY_OR_FRAGMENT_SINGLE}`,
      );
    });

    it.each(['127.0.0.1:18080', 'ntfy.example.com', '//ntfy.example.com'])(
      'fails startup on the NTFY_BASE_URL %j, which does not parse, quoting no part of it',
      (value) => {
        process.env.NTFY_BASE_URL = value;
        expect(configError().message).toBe(
          `Server config validation failed:\n  - NTFY_BASE_URL (servers.0.baseUrl): ${NOT_ABSOLUTE}`,
        );
      },
    );
  });

  describe('NTFY_SERVERS registry', () => {
    it('parses a multi-entry registry', () => {
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: 'https://ntfy.sh' },
        { baseUrl: 'https://ntfy.example.com', authToken: 'tk_xyz' },
        { baseUrl: 'https://ntfy.corp.com/', authUsername: 'u', authPassword: 'p' },
      ]);
      const cfg = getServerConfig();
      expect(cfg.servers).toHaveLength(3);
      expect(cfg.servers[0]?.baseUrl).toBe('https://ntfy.sh');
      expect(cfg.servers[1]?.authToken).toBe('tk_xyz');
      expect(cfg.servers[2]?.baseUrl).toBe('https://ntfy.corp.com');
      expect(cfg.servers[2]?.authUsername).toBe('u');
    });

    it('takes precedence over the shorthand vars when both are set', () => {
      process.env.NTFY_BASE_URL = 'https://shorthand.example.com';
      process.env.NTFY_AUTH_TOKEN = 'tk_shorthand';
      process.env.NTFY_SERVERS = JSON.stringify([{ baseUrl: 'https://registry.example.com' }]);
      const cfg = getServerConfig();
      expect(cfg.servers).toHaveLength(1);
      expect(cfg.servers[0]?.baseUrl).toBe('https://registry.example.com');
      expect(cfg.servers[0]?.authToken).toBeUndefined();
    });

    it('rejects invalid JSON', () => {
      process.env.NTFY_SERVERS = '{not json';
      expect(() => getServerConfig()).toThrow(/not valid JSON/i);
    });

    it.each([
      [
        'an unquoted token',
        '[{"baseUrl":"https://ntfy.internal.test","authToken":tk_SECRETVALUE}]',
      ],
      [
        'a trailing comma after a password',
        '[{"baseUrl":"https://ntfy.internal.test","authUsername":"u","authPassword":"hunter2SECRET"},]',
      ],
      ['a bare URL', 'http://u:SECRET@h.io'],
    ])('quotes no part of a value that is not valid JSON: %s', (_case, raw) => {
      process.env.NTFY_SERVERS = raw;
      let failure: unknown;
      try {
        getServerConfig();
      } catch (err) {
        failure = err;
      }
      expect(failure).toBeInstanceOf(Error);
      const { message, cause } = failure as Error;
      expect(message).toMatch(/not valid JSON/i);
      expect(message).not.toMatch(/SECRET|hunter2|tk_|internal\.test|h\.io/);
      expect(cause).toBeUndefined();
    });

    it('rejects a non-array value', () => {
      process.env.NTFY_SERVERS = JSON.stringify({ baseUrl: 'https://ntfy.sh' });
      expect(() => getServerConfig()).toThrow(/JSON array/i);
    });

    it('rejects an empty array', () => {
      process.env.NTFY_SERVERS = '[]';
      expect(() => getServerConfig()).toThrow();
    });

    it('rejects duplicate baseUrls', () => {
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: 'https://ntfy.sh' },
        { baseUrl: 'https://ntfy.sh/' },
      ]);
      expect(() => getServerConfig()).toThrow(/Duplicate server baseUrl/i);
    });

    it('names the earlier entry of a duplicate, never the URL', () => {
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: 'https://ntfy.example.com/team' },
        { baseUrl: 'https://ntfy.example.com/team/' },
      ]);
      const err = configError();
      expect(err.message).toContain('NTFY_SERVERS[1].baseUrl (servers.1.baseUrl)');
      expect(err.message).toContain('NTFY_SERVERS[0]');
      expect(err.message).not.toContain('ntfy.example.com');
    });

    it("fails startup on an entry whose baseUrl carries credentials, naming the entry's own auth fields", () => {
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: 'https://ntfy.sh' },
        { baseUrl: `https://${USER}:${PASSWORD}@ntfy.example.com`, authToken: 'tk_other' },
      ]);
      const err = configError();
      expect(err.message).toContain('NTFY_SERVERS[1].baseUrl (servers.1.baseUrl)');
      for (const field of ['`authUsername`', '`authPassword`', '`authToken`']) {
        expect(err.message).toContain(field);
      }
      expect(err.message).not.toContain('NTFY_AUTH_');
      expect(err.message).not.toContain('NTFY_SERVERS[0]');
      expect(JSON.stringify({ message: err.message, data: err.data })).not.toMatch(SECRET_PATTERN);
    });

    it('stores each entry base with case, port, and host form as written', () => {
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: 'http://127.0.0.1:18080/ntfy/' },
        { baseUrl: 'HTTP://127.0.0.1:18081' },
        { baseUrl: 'http://[::1]:18080' },
        { baseUrl: 'http://bücher.example' },
        { baseUrl: 'https://@ntfy.example.com' },
        { baseUrl: ' https://ntfy.sh:443 ' },
      ]);
      expect(getServerConfig().servers.map((s) => s.baseUrl)).toEqual([
        'http://127.0.0.1:18080/ntfy',
        'HTTP://127.0.0.1:18081',
        'http://[::1]:18080',
        'http://bücher.example',
        'https://ntfy.example.com',
        'https://ntfy.sh:443',
      ]);
    });

    it.each([
      ['a scheme-less userinfo', 'admin:REDACTED@ntfy.example.com', NOT_HTTP],
      ['a host and port with no scheme', 'localhost:18080', NOT_HTTP],
      ['a query', 'http://127.0.0.1:18080?auth=QSECRET', QUERY_OR_FRAGMENT_REGISTRY],
      ['a fragment', 'http://127.0.0.1:18080#frag', QUERY_OR_FRAGMENT_REGISTRY],
      ['a value that does not parse', 'ntfy.example.com', NOT_ABSOLUTE],
    ])(
      'fails startup on an entry with %s, naming the entry and quoting no part of it (#65, #67)',
      (_label, baseUrl, line) => {
        process.env.NTFY_SERVERS = JSON.stringify([
          { baseUrl: 'https://ntfy.sh' },
          { baseUrl, authToken: 'tk_other' },
        ]);
        expect(configError().message).toBe(
          `Server config validation failed:\n  - NTFY_SERVERS[1].baseUrl (servers.1.baseUrl): ${line}`,
        );
      },
    );

    it('quotes no credential when two entries carrying it differ only by a trailing slash', () => {
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: `https://${USER}:${PASSWORD}@ntfy.example.com` },
        { baseUrl: `https://${USER}:${PASSWORD}@ntfy.example.com/` },
      ]);
      const err = configError();
      expect(err.message).toContain('NTFY_SERVERS[0].baseUrl (servers.0.baseUrl)');
      expect(err.message).toContain('NTFY_SERVERS[1].baseUrl (servers.1.baseUrl)');
      expect(JSON.stringify({ message: err.message, data: err.data })).not.toMatch(SECRET_PATTERN);
    });

    it('rejects mixing bearer and basic auth on a single entry', () => {
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: 'https://ntfy.sh', authToken: 'tk_abc', authUsername: 'u', authPassword: 'p' },
      ]);
      expect(() => getServerConfig()).toThrow(/mutually exclusive/i);
    });

    it('rejects partial basic auth on a single entry', () => {
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: 'https://ntfy.sh', authUsername: 'u' },
      ]);
      expect(() => getServerConfig()).toThrow(/Basic auth requires both/i);
    });
  });

  describe('NTFY_API_KEY (deprecated alias)', () => {
    it('promotes NTFY_API_KEY into authToken when NTFY_AUTH_TOKEN is unset', () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      process.env.NTFY_API_KEY = 'tk_legacy';
      const cfg = getServerConfig();
      expect(cfg.servers[0]?.authToken).toBe('tk_legacy');
      expect(stderr).toHaveBeenCalled();
      const writes = stderr.mock.calls.map((c) => String(c[0]));
      expect(writes.some((w) => /NTFY_API_KEY is deprecated/i.test(w))).toBe(true);
    });

    it('NTFY_AUTH_TOKEN takes precedence over NTFY_API_KEY without warning', () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      process.env.NTFY_AUTH_TOKEN = 'tk_new';
      process.env.NTFY_API_KEY = 'tk_legacy';
      const cfg = getServerConfig();
      expect(cfg.servers[0]?.authToken).toBe('tk_new');
      const warned = stderr.mock.calls
        .map((c) => String(c[0]))
        .some((w) => /NTFY_API_KEY is deprecated/i.test(w));
      expect(warned).toBe(false);
    });
  });

  describe('default topic and numeric coercion', () => {
    it('rejects a default topic with disallowed characters', () => {
      process.env.NTFY_DEFAULT_TOPIC = 'has spaces';
      expect(() => getServerConfig()).toThrow();
    });

    it('rejects a default topic longer than 64 chars', () => {
      process.env.NTFY_DEFAULT_TOPIC = 'a'.repeat(65);
      expect(() => getServerConfig()).toThrow();
    });

    it('accepts a valid default topic', () => {
      process.env.NTFY_DEFAULT_TOPIC = 'my_default-topic';
      const cfg = getServerConfig();
      expect(cfg.defaultTopic).toBe('my_default-topic');
    });

    it('coerces NTFY_REQUEST_TIMEOUT_MS / NTFY_MAX_RETRIES from strings', () => {
      process.env.NTFY_REQUEST_TIMEOUT_MS = '5000';
      process.env.NTFY_MAX_RETRIES = '7';
      const cfg = getServerConfig();
      expect(cfg.requestTimeoutMs).toBe(5000);
      expect(cfg.maxRetries).toBe(7);
    });

    it('rejects a non-positive request timeout', () => {
      process.env.NTFY_REQUEST_TIMEOUT_MS = '0';
      expect(() => getServerConfig()).toThrow();
    });

    it('rejects a negative max-retries value', () => {
      process.env.NTFY_MAX_RETRIES = '-1';
      expect(() => getServerConfig()).toThrow();
    });
  });

  describe('NTFY_BLOCK_PRIVATE_HOSTS', () => {
    it('defaults to off so existing deployments are unaffected', () => {
      expect(getServerConfig().blockPrivateHosts).toBe(false);
    });

    it.each(['true', '1', 'yes', 'on'])('reads %j as on', (value) => {
      process.env.NTFY_BLOCK_PRIVATE_HOSTS = value;
      expect(getServerConfig().blockPrivateHosts).toBe(true);
    });

    it.each(['false', '0', 'no', 'off'])('reads %j as off', (value) => {
      process.env.NTFY_BLOCK_PRIVATE_HOSTS = value;
      expect(getServerConfig().blockPrivateHosts).toBe(false);
    });

    it('treats an empty value as unset rather than a parse failure', () => {
      process.env.NTFY_BLOCK_PRIVATE_HOSTS = '';
      expect(getServerConfig().blockPrivateHosts).toBe(false);
    });

    it('names the env var when the value is not a recognized boolean', () => {
      process.env.NTFY_BLOCK_PRIVATE_HOSTS = 'maybe';
      expect(() => getServerConfig()).toThrow(/NTFY_BLOCK_PRIVATE_HOSTS/);
    });
  });

  describe('NTFY_CLAMP_LIMITS', () => {
    it('defaults to on, clamping an over-cap `limit` rather than rejecting it', () => {
      expect(getServerConfig().clampLimits).toBe(true);
    });

    it.each(['true', '1', 'yes', 'on'])('reads %j as on', (value) => {
      process.env.NTFY_CLAMP_LIMITS = value;
      expect(getServerConfig().clampLimits).toBe(true);
    });

    it.each(['false', '0', 'no', 'off', 'FALSE'])('reads %j as off', (value) => {
      process.env.NTFY_CLAMP_LIMITS = value;
      expect(getServerConfig().clampLimits).toBe(false);
    });

    it('fails with a ConfigurationError naming the variable for an unrecognized value', () => {
      process.env.NTFY_CLAMP_LIMITS = 'maybe';
      expect(() => getServerConfig()).toThrow(
        expect.objectContaining({
          code: JsonRpcErrorCode.ConfigurationError,
          message: expect.stringMatching(/NTFY_CLAMP_LIMITS \(clampLimits\)/),
        }),
      );
    });
  });

  /**
   * The module-scope gate reads this flag through `isEmojiTagsEnabled()`, which
   * takes an unrecognized value as off; this parse, run in `setup()`, is what
   * fails startup on it, so the banner names the variable.
   */
  describe('NTFY_ENABLE_EMOJI_TAGS', () => {
    it('defaults to on', () => {
      expect(getServerConfig().enableEmojiTags).toBe(true);
    });

    it.each(['false', '0', 'no', 'off', 'n', 'DISABLED'])('reads %j as off', (value) => {
      process.env.NTFY_ENABLE_EMOJI_TAGS = value;
      expect(getServerConfig().enableEmojiTags).toBe(false);
    });

    it('fails with a ConfigurationError naming the variable for an unrecognized value', () => {
      process.env.NTFY_ENABLE_EMOJI_TAGS = 'maybe';
      expect(configError().message).toMatch(/NTFY_ENABLE_EMOJI_TAGS \(enableEmojiTags\)/);
    });

    it('is named beside another invalid variable in the same report', () => {
      process.env.NTFY_ENABLE_EMOJI_TAGS = 'maybe';
      process.env.NTFY_CLAMP_LIMITS = 'maybe';
      const { message } = configError();
      expect(message).toMatch(/NTFY_ENABLE_EMOJI_TAGS \(enableEmojiTags\)/);
      expect(message).toMatch(/NTFY_CLAMP_LIMITS \(clampLimits\)/);
    });

    it('is named by its own variable when NTFY_SERVERS supplies the servers', () => {
      process.env.NTFY_SERVERS = JSON.stringify([{ baseUrl: 'https://ntfy.example.com' }]);
      process.env.NTFY_ENABLE_EMOJI_TAGS = 'maybe';
      expect(configError().message).toMatch(/NTFY_ENABLE_EMOJI_TAGS \(enableEmojiTags\)/);
    });
  });

  describe('blank and unsubstituted placeholder values', () => {
    const DEFAULTS = {
      servers: [{ baseUrl: 'https://ntfy.sh' }],
      requestTimeoutMs: 15_000,
      maxRetries: 3,
      blockPrivateHosts: false,
      clampLimits: true,
      enableEmojiTags: true,
    };

    /** A whole-value `${name}` reference an install host forwarded unsubstituted. */
    const placeholder = (name: string) => `\${${name}}`;

    const cases = KEYS.flatMap((key) => [
      [key, ''],
      [key, '   '],
      [key, placeholder(key)],
      [key, placeholder('user_config.value')],
    ]);

    it.each(cases)('reads %s=%j as unset', (key, value) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      process.env[key] = value;
      const cfg = getServerConfig();
      expect(cfg).toEqual(DEFAULTS);
      expect(cfg.defaultTopic).toBeUndefined();
      expect(stderr).not.toHaveBeenCalled();
    });

    it('falls back to NTFY_API_KEY, with the deprecation warning, when NTFY_AUTH_TOKEN is blank', () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      process.env.NTFY_AUTH_TOKEN = '';
      process.env.NTFY_API_KEY = 'tk_legacy';
      expect(getServerConfig().servers[0]?.authToken).toBe('tk_legacy');
      const writes = stderr.mock.calls.map((c) => String(c[0]));
      expect(writes.some((w) => /NTFY_API_KEY is deprecated/i.test(w))).toBe(true);
    });

    it('treats a placeholder username as unset, so a lone password still fails naming NTFY_AUTH_USERNAME', () => {
      process.env.NTFY_AUTH_USERNAME = placeholder('NTFY_AUTH_USERNAME');
      process.env.NTFY_AUTH_PASSWORD = 'pass';
      expect(() => getServerConfig()).toThrow(/NTFY_AUTH_USERNAME.*Basic auth requires both/);
    });

    it('keeps a value that only contains a placeholder', () => {
      const token = `tk_${placeholder('suffix')}`;
      process.env.NTFY_AUTH_TOKEN = token;
      expect(getServerConfig().servers[0]?.authToken).toBe(token);
    });

    it('still names the env var for a non-blank invalid value', () => {
      process.env.NTFY_REQUEST_TIMEOUT_MS = 'soon';
      expect(() => getServerConfig()).toThrow(/NTFY_REQUEST_TIMEOUT_MS/);
    });
  });

  describe('memoization', () => {
    it('caches the parsed config across calls', () => {
      const a = getServerConfig();
      const b = getServerConfig();
      expect(a).toBe(b);
    });

    it('resetServerConfig forces re-parse on the next call', () => {
      const before = getServerConfig();
      expect(before.servers[0]?.baseUrl).toBe('https://ntfy.sh');
      resetServerConfig();
      process.env.NTFY_BASE_URL = 'https://later.example.com';
      const after = getServerConfig();
      expect(after.servers[0]?.baseUrl).toBe('https://later.example.com');
      expect(after).not.toBe(before);
    });
  });
});

describe('isEmojiTagsEnabled', () => {
  beforeEach(() => {
    resetServerConfig();
    for (const k of KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
    resetServerConfig();
  });

  it('defaults to on when NTFY_ENABLE_EMOJI_TAGS is unset', () => {
    expect(isEmojiTagsEnabled()).toBe(true);
  });

  it.each(['', '   ', `\${NTFY_ENABLE_EMOJI_TAGS}`, `\${user_config.emoji}`])(
    'reads the blank or placeholder value %j as unset, so on',
    (value) => {
      process.env.NTFY_ENABLE_EMOJI_TAGS = value;
      expect(isEmojiTagsEnabled()).toBe(true);
    },
  );

  it.each(['true', '1', 'yes', 'on', 'TRUE'])('reads %j as on', (value) => {
    process.env.NTFY_ENABLE_EMOJI_TAGS = value;
    expect(isEmojiTagsEnabled()).toBe(true);
  });

  it.each(['false', '0', 'no', 'off', 'False'])('reads %j as off', (value) => {
    process.env.NTFY_ENABLE_EMOJI_TAGS = value;
    expect(isEmojiTagsEnabled()).toBe(false);
  });

  it('reads an unrecognized value as off and leaves its report to getServerConfig', () => {
    process.env.NTFY_ENABLE_EMOJI_TAGS = 'maybe';
    expect(isEmojiTagsEnabled()).toBe(false);
    expect(() => getServerConfig()).toThrow(
      expect.objectContaining({
        code: JsonRpcErrorCode.ConfigurationError,
        message: expect.stringContaining('NTFY_ENABLE_EMOJI_TAGS (enableEmojiTags)'),
      }),
    );
  });

  it('reads only its own variable, so another invalid NTFY_* value is left for getServerConfig', () => {
    process.env.NTFY_BASE_URL = 'not-a-url';
    process.env.NTFY_ENABLE_EMOJI_TAGS = 'false';
    expect(isEmojiTagsEnabled()).toBe(false);
    expect(() => getServerConfig()).toThrow(/NTFY_BASE_URL/);
  });

  it('caches the first parse until resetServerConfig', () => {
    process.env.NTFY_ENABLE_EMOJI_TAGS = 'false';
    expect(isEmojiTagsEnabled()).toBe(false);
    process.env.NTFY_ENABLE_EMOJI_TAGS = 'true';
    expect(isEmojiTagsEnabled()).toBe(false);
    resetServerConfig();
    expect(isEmojiTagsEnabled()).toBe(true);
  });
});
