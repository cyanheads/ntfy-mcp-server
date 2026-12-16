/**
 * @fileoverview Tests for `ntfy_manage_message` — clear and delete dispatch,
 * reason mapping (not_found for every 404 / forbidden_topic only on ntfy's own
 * 401/403 envelope / not_ntfy_endpoint for any other answer without one /
 * rate_limited / upstream_unreachable / upstream_malformed without a
 * resend / generic rethrow), values in thrown messages quoted as plain text,
 * the advertised annotations and the
 * no-dedupe guarantee they reflect, default-topic resolution,
 * missing-topic ValidationError,
 * base_url override plus its scheme validation and its refusal above the
 * consent gate (credentials, query or fragment, no parse — no prompt, record, or request), an
 * empty userinfo asked about and sent as the bare host, format() rendering for both
 * operations, the `quota` enrichment and its `**Quota:**` line in `content[]`,
 * and the consent gate across both round trips — the first round's
 * `input_required` result, its prompt contents (the ntfy server, topic,
 * `sequence_id`, and operation), and the consent record it
 * stores; the round that redeems that record (accepted, refused, cancelled,
 * schema-invalid, wrong response kind); and every round that must ask again
 * instead of acting (replay, pre-answer, fabricated or malformed id, a record
 * minted for another target, operation, tool, or caller, an expired record).
 * @module tests/tools/ntfy-manage-message.tool
 */

import type { AuthContext, InputRequiredResult } from '@cyanheads/mcp-ts-core';
import {
  forbidden,
  invalidParams,
  JsonRpcErrorCode,
  type McpError,
  notFound,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  expectInputRequired,
  getEnrichment,
  type MockContextOptions,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getServerConfig, resetServerConfig } from '@/config/server-config.js';
import { ntfyManageMessage } from '@/mcp-server/tools/definitions/ntfy-manage-message.tool.js';
import { ntfyPublishMessage } from '@/mcp-server/tools/definitions/ntfy-publish-message.tool.js';
import { initNtfyService, resetNtfyService } from '@/services/ntfy/ntfy-service.js';
import { readCommonMark } from '../helpers/commonmark.js';

/** The `content[]` error line the framework builds from `message`, as a CommonMark parse reads it. */
const renderedError = (message: string) =>
  readCommonMark(`Error: ${escapeMarkdownInline(message)}`);

const ENV_KEYS = [
  'NTFY_BASE_URL',
  'NTFY_DEFAULT_TOPIC',
  'NTFY_AUTH_TOKEN',
  'NTFY_AUTH_USERNAME',
  'NTFY_AUTH_PASSWORD',
  'NTFY_REQUEST_TIMEOUT_MS',
  'NTFY_MAX_RETRIES',
] as const;

function freshService() {
  return initNtfyService({
    servers: [{ baseUrl: 'https://ntfy.test' }],
    requestTimeoutMs: 1000,
    maxRetries: 0,
  } as never);
}

/** The wire shape of the embedded `elicitation/create` request the gate emits. */
type ElicitParams = {
  message: string;
  requestedSchema: { properties: Record<string, { type: string }>; required?: string[] };
};

type ManageInput = ReturnType<typeof ntfyManageMessage.input.parse>;

/** The context `ntfyManageMessage.handler` takes. */
type HandlerCtx = Parameters<typeof ntfyManageMessage.handler>[1];

const ACCEPT = { action: 'accept', content: { confirm: true } } as const;

/** Where the gate keeps the record a round-one prompt minted. */
const recordKey = (id: unknown) => `consent/${String(id)}`;

/**
 * Round one on its own context: the handler asks, and the record it stored
 * under the returned `requestState` is read back so a round-two context can
 * carry it — each mock context has its own `ctx.state`.
 */
async function askFirst(input: ManageInput, auth?: AuthContext) {
  const first = createMockContext({ errors: ntfyManageMessage.errors, ...(auth ? { auth } : {}) });
  const asked = await expectInputRequired(() => ntfyManageMessage.handler(input, first));
  return { asked, record: await first.state.get(recordKey(asked.requestState)) };
}

/** A round-two context: the reply, the round's `requestState`, and the record behind it. */
async function roundTwoCtx(
  requestState: unknown,
  record: unknown,
  reply: Record<string, unknown> = ACCEPT,
  auth?: AuthContext,
) {
  const ctx = createMockContext({
    errors: ntfyManageMessage.errors,
    inputResponses: { confirm: reply },
    requestState,
    ...(auth ? { auth } : {}),
  } as MockContextOptions<typeof ntfyManageMessage.errors>);
  if (record !== null) await ctx.state.set(recordKey(requestState), record);
  return ctx;
}

/**
 * The second round of a real exchange: round one asked about `input`, and this
 * context carries its record, its `requestState`, and the user's `reply`.
 */
async function approvedCtx(
  input: ManageInput,
  reply: Record<string, unknown> = ACCEPT,
  auth?: AuthContext,
) {
  const { asked, record } = await askFirst(input, auth);
  return roundTwoCtx(asked.requestState, record, reply, auth);
}

describe('ntfyManageMessage handler', () => {
  beforeEach(() => {
    resetServerConfig();
    resetNtfyService();
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.NTFY_BASE_URL = 'https://ntfy.test';
  });
  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    resetServerConfig();
    resetNtfyService();
    vi.restoreAllMocks();
  });

  it('forwards the operation and echoes the event envelope', async () => {
    const svc = freshService();
    const manage = vi.spyOn(svc, 'manage').mockResolvedValue({
      envelope: {
        id: 'evt_1',
        time: 1700000000,
        event: 'message_clear',
        topic: 'alerts',
        sequence_id: 'seq_1',
      },
    });

    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_1',
      operation: 'clear',
    });
    const result = await ntfyManageMessage.handler(input, await approvedCtx(input));

    expect(manage).toHaveBeenCalledWith('alerts', 'seq_1', 'clear', expect.objectContaining({}));
    expect(result).toEqual({
      event_id: 'evt_1',
      topic: 'alerts',
      sequence_id: 'seq_1',
      operation: 'clear',
      time: '2023-11-14T22:13:20.000Z',
    });
  });

  it('maps NotFound to reason `not_found`', async () => {
    const svc = freshService();
    vi.spyOn(svc, 'manage').mockRejectedValue(notFound('No such sequence'));
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_missing',
      operation: 'delete',
    });
    await expect(ntfyManageMessage.handler(input, await approvedCtx(input))).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('keeps the upstream explanation on a `not_found` failure whose declared recovery names the next step', async () => {
    const svc = freshService();
    vi.spyOn(svc, 'manage').mockRejectedValue(
      notFound('ntfy returned HTTP 404 Not Found: message not found or already expired', {
        status: 404,
        body: '{"code":40401,"http":404,"error":"message not found or already expired"}',
      }),
    );
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_missing',
      operation: 'delete',
    });
    const err = (await Promise.resolve(
      ntfyManageMessage.handler(input, await approvedCtx(input)),
    ).catch((e: unknown) => e)) as McpError;

    expect(err.message).toContain('message not found or already expired');
    expect(err.data?.reason).toBe('not_found');
    // The framework puts the declared entry's recovery on the wire for this reason.
    expect(ntfyManageMessage.errors?.find((e) => e.reason === 'not_found')?.recovery).toContain(
      'ntfy_fetch_messages',
    );
  });

  it.each([
    [
      "ntfy's 403 envelope",
      403,
      '{"code":40301,"http":403,"error":"forbidden","link":"https://ntfy.sh/docs/publish/#authentication"}',
      'forbidden_topic',
    ],
    [
      "ntfy's 401 envelope",
      401,
      '{"code":40101,"http":401,"error":"unauthorized","link":"https://ntfy.sh/docs/publish/#authentication"}',
      'forbidden_topic',
    ],
    [
      "a proxy's HTML 403",
      403,
      '<html><head><title>403 Forbidden</title></head></html>',
      // Something other than ntfy answered (#55): its own reason, never the auth one.
      'not_ntfy_endpoint',
    ],
  ])('labels %s through the real service (#45)', async (_label, status, body, reason) => {
    const upstream = stubNtfy(() => new Response(body, { status }));
    const input = ntfyManageMessage.input.parse({
      topic: 'protected',
      sequence_id: 'seq_1',
      operation: 'clear',
    });
    const err = (await Promise.resolve(
      ntfyManageMessage.handler(input, await approvedCtx(input)),
    ).catch((e: unknown) => e)) as McpError;
    expect(upstream).toHaveBeenCalledTimes(1);
    // `forbidden_topic` carries its declared `Forbidden`; the HTML 403 keeps the status-mapped one.
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.message).toContain(`HTTP ${status}`);
    expect(err.data?.reason).toBe(reason);
  });

  it('uses NTFY_DEFAULT_TOPIC when topic is omitted', async () => {
    process.env.NTFY_DEFAULT_TOPIC = 'fallback';
    const svc = freshService();
    const manage = vi.spyOn(svc, 'manage').mockResolvedValue({
      envelope: {
        id: 'evt_1',
        time: 1,
        event: 'message_delete',
        topic: 'fallback',
        sequence_id: 'seq_1',
      },
    });
    const input = ntfyManageMessage.input.parse({
      sequence_id: 'seq_1',
      operation: 'delete',
    });
    await ntfyManageMessage.handler(input, await approvedCtx(input));
    expect(manage.mock.calls[0]?.[0]).toBe('fallback');
  });

  it('renders the operation banner in format()', () => {
    const blocks = ntfyManageMessage.format!({
      event_id: 'evt_1',
      topic: 'alerts',
      sequence_id: 'seq_1',
      operation: 'delete',
      time: '2023-11-14T22:13:20.000Z',
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('DELETED');
    expect(text).toContain('alerts');
    expect(text).toContain('seq_1');
    expect(text).toContain('evt_1');
    expect(text).toContain('2023-11-14T22:13:20.000Z');
  });

  it('dispatches the `delete` operation distinctly from `clear`', async () => {
    const svc = freshService();
    const manage = vi.spyOn(svc, 'manage').mockResolvedValue({
      envelope: {
        id: 'evt_2',
        time: 1700000000,
        event: 'message_delete',
        topic: 'alerts',
        sequence_id: 'seq_2',
      },
    });
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_2',
      operation: 'delete',
    });
    const result = await ntfyManageMessage.handler(input, await approvedCtx(input));
    expect(manage).toHaveBeenCalledWith('alerts', 'seq_2', 'delete', expect.objectContaining({}));
    expect(result.operation).toBe('delete');
  });

  it('renders the `CLEARED` banner for clear operations', () => {
    const blocks = ntfyManageMessage.format!({
      event_id: 'evt_3',
      topic: 'alerts',
      sequence_id: 'seq_3',
      operation: 'clear',
      time: '2023-11-14T22:13:20.000Z',
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('CLEARED');
    expect(text).toContain('Operation: clear');
  });

  it('renders plain identifiers in format() exactly as before the literal() sweep', () => {
    const blocks = ntfyManageMessage.format!({
      event_id: 'evt_1',
      topic: 'alerts',
      sequence_id: 'seq_1',
      operation: 'delete',
      time: '2023-11-14T22:13:20.000Z',
    });
    expect((blocks[0] as { text: string }).text).toBe(
      '**DELETED** sequence `seq_1` on topic `alerts`\nEvent ID: `evt_1`\nOperation: delete\nTime: 2023-11-14T22:13:20.000Z',
    );
  });

  it('renders the topic, sequence, and event ID ntfy echoes as code spans, keeping structuredContent raw', async () => {
    const svc = freshService();
    vi.spyOn(svc, 'manage').mockResolvedValue({
      envelope: {
        id: '<i>e</i>',
        time: 1700000000,
        event: 'message_delete',
        topic: '[x](y)',
        sequence_id: 'a`b',
      },
    });
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_1',
      operation: 'delete',
    });
    const result = await ntfyManageMessage.handler(input, await approvedCtx(input));

    expect(result).toMatchObject({ event_id: '<i>e</i>', topic: '[x](y)', sequence_id: 'a`b' });
    const text = (ntfyManageMessage.format!(result)[0] as { text: string }).text;
    expect(text.split('\n').slice(0, 2)).toEqual([
      '**DELETED** sequence ``a`b`` on topic `[x](y)`',
      'Event ID: `<i>e</i>`',
    ]);
  });

  it('moves an echoed value with a line break into its own `text` fence', () => {
    const blocks = ntfyManageMessage.format!({
      event_id: 'evt_1',
      topic: 'alerts',
      sequence_id: 'seq\n# forged',
      operation: 'clear',
      time: '2023-11-14T22:13:20.000Z',
    });
    expect((blocks[0] as { text: string }).text).toContain(
      '**CLEARED** sequence \n```text\nseq\n# forged\n```\n on topic `alerts`',
    );
  });

  it.each([
    [
      'forbidden_topic',
      forbidden('', { status: 403, body: '{"code":40301,"http":403,"error":"forbidden"}' }),
      'ntfy refused access to the topic.',
    ],
    ['not_found', notFound(''), 'No cached message "_seq_" on the topic.'],
  ])(
    'falls back to a message without the topic when ntfy gave no %s explanation',
    async (reason, upstreamErr, message) => {
      const svc = freshService();
      vi.spyOn(svc, 'manage').mockRejectedValue(upstreamErr);
      const input = ntfyManageMessage.input.parse({
        topic: '_secret_',
        sequence_id: '_seq_',
        operation: 'delete',
      });
      const err = (await Promise.resolve(
        ntfyManageMessage.handler(input, await approvedCtx(input)),
      ).catch((e: unknown) => e)) as McpError;
      expect(err).toMatchObject({ message, data: { reason } });
      expect(renderedError(err.message)).toBe(`Error: ${message}`);
    },
  );

  it('throws ValidationError when neither topic nor NTFY_DEFAULT_TOPIC is set', async () => {
    freshService();
    const ctx = createMockContext({ errors: ntfyManageMessage.errors });
    const input = ntfyManageMessage.input.parse({
      sequence_id: 'seq_x',
      operation: 'clear',
    });
    await expect(ntfyManageMessage.handler(input, ctx)).rejects.toThrow(/Topic is required/);
  });

  it('forwards `base_url` (trailing-slash-normalized) to the service', async () => {
    const svc = freshService();
    const manage = vi.spyOn(svc, 'manage').mockResolvedValue({
      envelope: {
        id: 'evt_4',
        time: 1700000000,
        event: 'message_delete',
        topic: 'alerts',
        sequence_id: 'seq_4',
      },
    });
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_4',
      operation: 'delete',
      base_url: 'https://other.example.com/',
    });
    await ntfyManageMessage.handler(input, await approvedCtx(input));
    expect(manage.mock.calls[0]?.[3]).toMatchObject({ baseUrl: 'https://other.example.com' });
  });

  it('describes `base_url` credential forwarding as keyed on every registered server', () => {
    const description = ntfyManageMessage.input.shape.base_url.description ?? '';
    expect(description).toContain('only when the override matches a registered server');
    expect(description).toContain('`NTFY_SERVERS` entry');
    expect(description).not.toContain('differs from the configured base URL');
  });

  it.each(['ftp://ntfy.example.com', 'ntfy.example.com', 'https://ntfy example.com'])(
    'rejects the %j base_url at the schema boundary',
    (base_url) => {
      expect(() =>
        ntfyManageMessage.input.parse({
          topic: 'alerts',
          sequence_id: 'seq_1',
          operation: 'clear',
          base_url,
        }),
      ).toThrow();
    },
  );

  it('treats an empty `base_url` from a form client as no override', async () => {
    const svc = freshService();
    const manage = vi.spyOn(svc, 'manage').mockResolvedValue({
      envelope: {
        id: 'evt_5',
        time: 1700000000,
        event: 'message_clear',
        topic: 'alerts',
        sequence_id: 'seq_5',
      },
    });
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_5',
      operation: 'clear',
      base_url: '',
    });
    await ntfyManageMessage.handler(input, await approvedCtx(input));
    expect(manage.mock.calls[0]?.[3]).toMatchObject({ baseUrl: undefined });
  });

  /**
   * #58: the handler resolves `base_url` above the consent gate, so a value the
   * guard refuses fails there — no prompt names it, no consent record stores
   * it, and no request carries it.
   */
  describe('a `base_url` the guard refuses (#58)', () => {
    /** ntfy at every host, answering a delete — what the unfixed handler reached once approved. */
    const anyNtfy = () =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        Response.json({
          id: 'evt_58',
          time: 1700000000,
          event: 'message_delete',
          topic: 'alerts',
          sequence_id: 'seq_1',
        }),
      );

    const gated = (base_url: string) =>
      ntfyManageMessage.input.parse({
        topic: 'alerts',
        sequence_id: 'seq_1',
        operation: 'delete',
        base_url,
      });

    it.each([
      ['credentials', 'https://probeuser:pwSECRET@ntfy.example.com', 'credentials'],
      ['a host that does not parse', 'http://probeuser:pwSECRET@[::1', 'not an absolute URL'],
      // #67: a query can hold ntfy's `auth` parameter.
      ['a query', 'http://127.0.0.1:18080?auth=pwSECRET', 'query string or fragment'],
      ['a bare fragment', 'http://127.0.0.1:18080#', 'query string or fragment'],
    ])(
      'refuses one carrying %s without asking first, quoting neither credential',
      async (_label, base_url, says) => {
        freshService();
        const upstream = anyNtfy();
        const ctx = createMockContext({ errors: ntfyManageMessage.errors });
        // Asking first would surface as an input request, not as this refusal.
        const err = (await Promise.resolve(ntfyManageMessage.handler(gated(base_url), ctx)).catch(
          (e: unknown) => e,
        )) as McpError;
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining(says),
          data: { baseUrlRejected: true },
        });
        expect(JSON.stringify({ message: err.message, data: err.data })).not.toMatch(
          /probeuser|pwSECRET/,
        );
        expect((await ctx.state.list('consent/')).items).toEqual([]);
        expect(upstream).not.toHaveBeenCalled();
      },
    );

    it('asks about, stores, and clears an empty-userinfo base as the bare host', async () => {
      freshService();
      const upstream = anyNtfy();
      const input = gated('https://@other.example.com/');

      const { record } = await askFirst(input);
      expect(JSON.stringify(record)).not.toContain('@');

      await ntfyManageMessage.handler(input, await approvedCtx(input));
      expect(String(upstream.mock.calls[0]?.[0])).toBe('https://other.example.com/alerts/seq_1');
    });
  });

  it('maps a retry-exhausted network error to `upstream_unreachable`', async () => {
    const svc = freshService();
    vi.spyOn(svc, 'manage').mockRejectedValue(new Error('econnreset (failed after 3 attempts)'));
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_x',
      operation: 'clear',
    });
    await expect(ntfyManageMessage.handler(input, await approvedCtx(input))).rejects.toMatchObject({
      data: { reason: 'upstream_unreachable' },
    });
  });

  it('maps a call that ran out of its deadline to `upstream_unreachable`', async () => {
    const svc = freshService();
    vi.spyOn(svc, 'manage').mockRejectedValue(
      timeout('ntfy clear exceeded its 50000ms retry deadline after 4 attempts.', {
        reason: 'retry_deadline_exceeded',
      }),
    );
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_x',
      operation: 'clear',
    });
    await expect(ntfyManageMessage.handler(input, await approvedCtx(input))).rejects.toMatchObject({
      data: { reason: 'upstream_unreachable' },
    });
  });

  it('maps a 429 that outlasts the retries to `rate_limited`, through the real service', async () => {
    initNtfyService({
      servers: [{ baseUrl: 'https://ntfy.test' }],
      requestTimeoutMs: 1000,
      maxRetries: 1,
    } as never);
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (new URL(String(url)).hostname !== 'ntfy.test') throw new Error(`Unmocked fetch: ${url}`);
      return new Response('{"code":42901,"http":429,"error":"limit reached: too many requests"}', {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    });
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_x',
      operation: 'delete',
    });
    const err = (await Promise.resolve(
      ntfyManageMessage.handler(input, await approvedCtx(input)),
    ).catch((e: unknown) => e)) as McpError;
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.data).toMatchObject({ reason: 'rate_limited', retryable: true });
    expect(err.message).toContain('limit reached: too many requests');
    expect(err.message).toContain('(failed after 2 attempts)');
    expect(ntfyManageMessage.errors?.find((e) => e.reason === 'rate_limited')).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      recovery: expect.stringContaining('rate-limit window'),
    });
  });

  /**
   * #60: a 429 carrying ntfy's envelope names the limit it hit; one without it
   * names none. The consent gate keeps `runToolContract` from reaching the
   * clear, so these read the thrown envelope: `data` is what
   * `structuredContent.error.data` carries, and the framework mirrors a
   * `data.recovery.hint` the message does not already hold into `content[]`.
   */
  describe('the limit a 429 names (#60)', () => {
    async function rateLimitedClear(body: string) {
      freshService();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (new URL(String(url)).hostname !== 'ntfy.test')
          throw new Error(`Unmocked fetch: ${url}`);
        return new Response(body, {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '26839' },
        });
      });
      const input = ntfyManageMessage.input.parse({
        topic: 'alerts',
        sequence_id: 'seq_x',
        operation: 'clear',
      });
      return (await Promise.resolve(
        ntfyManageMessage.handler(input, await approvedCtx(input)),
      ).catch((e: unknown) => e)) as McpError;
    }

    it("names ntfy's daily message quota (42908), beside the wait, in data and the hint", async () => {
      const err = await rateLimitedClear(
        '{"code":42908,"http":429,"error":"limit reached: daily message quota reached","link":"https://ntfy.sh/docs/publish/#limitations"}',
      );
      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data).toMatchObject({
        reason: 'rate_limited',
        retryAfter: '26839',
        limit: 'messages',
        recovery: {
          hint: expect.stringContaining(
            'daily message quota (limit `messages`) is used up: every publish, update, clear, and delete fails until it resets in 26839 seconds',
          ),
        },
      });
      const hint = (err.data as { recovery: { hint: string } }).recovery.hint;
      // Not already in the message, so `content[]` carries it on its `Recovery:` line.
      expect(err.message).toContain('limit reached: daily message quota reached');
      expect(err.message).not.toContain(hint);
      expect(JSON.stringify({ message: err.message, data: err.data })).not.toContain('alerts');
    });

    it("names no limit for a 429 without ntfy's envelope, leaving the declared recovery", async () => {
      const err = await rateLimitedClear('Too Many Requests\n');
      expect(err.data).toMatchObject({ reason: 'rate_limited', retryAfter: '26839' });
      expect(err.data).not.toHaveProperty('limit');
      // No hint on the throw: the framework fills the declared recovery in.
      expect(err.data).not.toHaveProperty('recovery');
    });
  });

  /**
   * A `200` whose body is not ntfy's event reply (#39), through the real service
   * with `NTFY_MAX_RETRIES` at 3: the request count is how many
   * `message_clear` / `message_delete` events went out.
   */
  it.each([
    ['clear', 'an empty body', '', undefined],
    ['delete', 'an HTML page', '<!doctype html><html>Captive portal</html>', 'text/html'],
    ['clear', 'JSON `null`', 'null', 'application/json'],
    [
      'delete',
      'an event with no `sequence_id`',
      '{"id":"e1","time":1,"event":"message_delete","topic":"alerts"}',
      'application/json',
    ],
  ] as const)(
    'fails a %s answered with %s as `upstream_malformed`, sending it once',
    async (operation, _label, text, contentType) => {
      initNtfyService({
        servers: [{ baseUrl: 'https://ntfy.test' }],
        requestTimeoutMs: 1000,
        maxRetries: 3,
      } as never);
      const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (new URL(String(url)).hostname !== 'ntfy.test')
          throw new Error(`Unmocked fetch: ${url}`);
        return new Response(text, {
          status: 200,
          ...(contentType ? { headers: { 'content-type': contentType } } : {}),
        });
      });
      const input = ntfyManageMessage.input.parse({
        topic: 'alerts',
        sequence_id: 'seq_x',
        operation,
      });
      const err = (await Promise.resolve(
        ntfyManageMessage.handler(input, await approvedCtx(input)),
      ).catch((e: unknown) => e)) as McpError;
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toMatchObject({ reason: 'upstream_malformed', retryable: false });
      expect(err.message).toContain(`${operation} was answered with HTTP 200`);
    },
  );

  it('declares `upstream_malformed` as not retryable, pointing at the cached event before a reissue', () => {
    const entry = ntfyManageMessage.errors?.find((e) => e.reason === 'upstream_malformed');
    expect(entry).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable, retryable: false });
    expect(entry?.recovery).toContain('`ntfy_fetch_messages`');
    expect(entry?.recovery).toContain('`message_clear` / `message_delete`');
    // An event emitted through an override is cached only on that server.
    expect(entry?.recovery).toContain('same `base_url`');
  });

  it('keeps `upstream_malformed` when the call deadline landed on the malformed reply', async () => {
    const svc = freshService();
    vi.spyOn(svc, 'manage').mockRejectedValue(
      serviceUnavailable(
        'The clear was answered with HTTP 200, but the reply is not an ntfy message: the body is empty. (failed after 1 attempt)',
        { reason: 'upstream_malformed', retryable: false, retryAttempts: 1, deadlineMs: 50_000 },
      ),
    );
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_x',
      operation: 'clear',
    });
    await expect(ntfyManageMessage.handler(input, await approvedCtx(input))).rejects.toMatchObject({
      data: { reason: 'upstream_malformed', retryable: false },
    });
  });

  /** Through the real service with `NTFY_MAX_RETRIES` at 3; the request count is the events sent. */
  function stubNtfy(respond: () => Response) {
    initNtfyService({
      servers: [{ baseUrl: 'https://ntfy.test' }],
      requestTimeoutMs: 1000,
      maxRetries: 3,
    } as never);
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (new URL(String(url)).hostname !== 'ntfy.test') throw new Error(`Unmocked fetch: ${url}`);
      return respond();
    });
  }

  it.each(['clear', 'delete'] as const)(
    'fails a %s whose reply resets mid-body as `upstream_malformed`, sending it once (#43)',
    async (operation) => {
      const upstream = stubNtfy(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"id":"e1","ti'));
                queueMicrotask(() =>
                  controller.error(
                    Object.assign(
                      new TypeError('ECONNRESET: The socket connection was closed unexpectedly.'),
                      {
                        code: 'ECONNRESET',
                      },
                    ),
                  ),
                );
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      );
      const input = ntfyManageMessage.input.parse({
        topic: 'alerts',
        sequence_id: 'seq_x',
        operation,
      });
      const err = (await Promise.resolve(
        ntfyManageMessage.handler(input, await approvedCtx(input)),
      ).catch((e: unknown) => e)) as McpError;
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toMatchObject({ reason: 'upstream_malformed', retryable: false });
      expect(err.message).toBe(
        `The ${operation} was answered with HTTP 200, but reading the reply failed: ECONNRESET: The socket connection was closed unexpectedly.`,
      );
    },
  );

  it('fails a 503 whose Retry-After outlasts the call as `upstream_unreachable`, sent once, naming the wait (#42)', async () => {
    const upstream = stubNtfy(
      () =>
        new Response('{"code":50301,"http":503,"error":"service unavailable"}', {
          status: 503,
          headers: { 'content-type': 'application/json', 'retry-after': '120' },
        }),
    );
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_x',
      operation: 'clear',
    });
    const err = (await Promise.resolve(
      ntfyManageMessage.handler(input, await approvedCtx(input)),
    ).catch((e: unknown) => e)) as McpError;
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.message).not.toMatch(/failed after/);
    expect(err.data).toMatchObject({
      reason: 'upstream_unreachable',
      retryAfter: '120',
      recovery: {
        hint: 'The ntfy server answered but asked to wait (Retry-After: 120); reissue the clear or delete once that wait has passed.',
      },
    });
    expect(err.data).not.toHaveProperty('retryAttempts');
  });

  /**
   * #55 through the real service: a non-404 answer without ntfy's envelope
   * carries `not_ntfy_endpoint`, while every 404 — with ntfy's 40401 envelope or
   * without any — stays `not_found`, the reason this tool has always given it.
   */
  it.each([
    [
      "example.com's HTML 405",
      405,
      'Method Not Allowed',
      '<!doctype html><html lang="en"><head><title>Example Domain</title></head></html>',
      JsonRpcErrorCode.InvalidRequest,
      'not_ntfy_endpoint',
      'ntfy.test returned HTTP 405 Method Not Allowed.',
    ],
    [
      'an HTML 404',
      404,
      'Not Found',
      '<html><head><title>404 Not Found</title></head></html>',
      JsonRpcErrorCode.NotFound,
      'not_found',
      'ntfy.test returned HTTP 404 Not Found.',
    ],
    [
      "ntfy's own 40401",
      404,
      'Not Found',
      '{"code":40401,"http":404,"error":"page not found"}',
      JsonRpcErrorCode.NotFound,
      'not_found',
      'ntfy returned HTTP 404 Not Found: page not found',
    ],
  ])(
    'fails %s with its own reason, sent once (#55)',
    async (_label, status, statusText, body, code, reason, message) => {
      const upstream = stubNtfy(() => new Response(body, { status, statusText }));
      const input = ntfyManageMessage.input.parse({
        topic: 'alerts',
        sequence_id: 'seq_1',
        operation: 'delete',
      });
      const err = (await Promise.resolve(
        ntfyManageMessage.handler(input, await approvedCtx(input)),
      ).catch((e: unknown) => e)) as McpError;
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(err.code).toBe(code);
      expect(err.message).toBe(message);
      expect(err.data?.reason).toBe(reason);
    },
  );

  it('declares `not_ntfy_endpoint` with a hint at `base_url`, `NTFY_BASE_URL`, and a proxy (#55)', () => {
    const entry = ntfyManageMessage.errors?.find((e) => e.reason === 'not_ntfy_endpoint');
    expect(entry).toMatchObject({ code: JsonRpcErrorCode.NotFound, retryable: false });
    for (const term of ['`base_url`', '`NTFY_BASE_URL`', 'proxy', 'clear or delete']) {
      expect(entry?.recovery).toContain(term);
    }
  });

  it('rethrows unclassified errors so the framework auto-classifier handles them', async () => {
    const svc = freshService();
    vi.spyOn(svc, 'manage').mockRejectedValue(invalidParams('weird upstream complaint'));
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_x',
      operation: 'clear',
    });
    await expect(
      ntfyManageMessage.handler(input, await approvedCtx(input)),
    ).rejects.not.toMatchObject({
      data: expect.objectContaining({ reason: expect.any(String) }),
    });
  });

  it('advertises destructive and open-world, never idempotent — each call appends an event', () => {
    expect(ntfyManageMessage.annotations).toEqual({
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it('sends every confirmed repeat of the same clear to ntfy, with no dedupe', async () => {
    freshService();
    let events = 0;
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (new URL(String(url)).hostname !== 'ntfy.test') throw new Error(`Unmocked fetch: ${url}`);
      expect(init?.method).toBe('PUT');
      events += 1;
      return Response.json({
        id: `evt_${events}`,
        time: 1700000000 + events,
        event: 'message_clear',
        topic: 'alerts',
        sequence_id: 's1',
      });
    });
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 's1',
      operation: 'clear',
    });

    const first = await ntfyManageMessage.handler(input, await approvedCtx(input));
    const second = await ntfyManageMessage.handler(input, await approvedCtx(input));

    expect(upstream).toHaveBeenCalledTimes(2);
    for (const call of upstream.mock.calls) {
      expect(String(call[0])).toBe('https://ntfy.test/alerts/s1/clear');
    }
    expect([first.event_id, second.event_id]).toEqual(['evt_1', 'evt_2']);
    expect(second.sequence_id).toBe('s1');
  });
});

describe('ntfyManageMessage consent gate', () => {
  beforeEach(() => {
    resetServerConfig();
    resetNtfyService();
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.NTFY_BASE_URL = 'https://ntfy.test';
  });
  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    resetServerConfig();
    resetNtfyService();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * The ntfy server at the HTTP boundary — every call is one outbound request,
   * so the call count is how many clear/delete events actually went out.
   */
  function fakeUpstream() {
    freshService();
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        id: 'evt_1',
        time: 1700000000,
        event: 'message_delete',
        topic: 'alerts',
        sequence_id: 'seq_1',
      }),
    );
  }

  const input = (overrides: Record<string, unknown> = {}) =>
    ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_1',
      operation: 'delete',
      ...overrides,
    });

  const ALICE: AuthContext = { clientId: 'client-a', sub: 'alice', scopes: [] };

  /** The elicitation params the first round hands back to the client. */
  function confirmRequest(asked: InputRequiredResult): ElicitParams {
    const request = asked.inputRequests?.confirm;
    if (!request) throw new Error('Expected a `confirm` input request.');
    expect(request.method).toBe('elicitation/create');
    return request.params as ElicitParams;
  }

  function firstRound(): Promise<InputRequiredResult> {
    return expectInputRequired(() =>
      ntfyManageMessage.handler(input(), createMockContext({ errors: ntfyManageMessage.errors })),
    );
  }

  it('asks before touching the upstream and names the topic, sequence_id, and operation', async () => {
    const upstream = fakeUpstream();

    const { message } = confirmRequest(await firstRound());

    expect(message).toContain('alerts');
    expect(message).toContain('seq_1');
    expect(message).toMatch(/delete/i);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('sends a requestState with the prompt that names a record it stored', async () => {
    const upstream = fakeUpstream();

    const { asked, record } = await askFirst(input());

    expect(asked.requestState).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(record).not.toBeNull();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('advertises a single boolean `confirm` field on the prompt schema', async () => {
    fakeUpstream();
    const { requestedSchema } = confirmRequest(await firstRound());

    expect(Object.keys(requestedSchema.properties)).toEqual(['confirm']);
    expect(requestedSchema.properties.confirm?.type).toBe('boolean');
    expect(requestedSchema.required).toEqual(['confirm']);
  });

  it('describes the operation being asked about, not a fixed prompt', async () => {
    fakeUpstream();
    const asked = await expectInputRequired(() =>
      ntfyManageMessage.handler(
        input({ operation: 'clear' }),
        createMockContext({ errors: ntfyManageMessage.errors }),
      ),
    );
    const { message } = confirmRequest(asked);
    expect(message).toBe(
      'Clear ntfy notification `seq_1` on topic `alerts` at `https://ntfy.test`? Subscribers receive a message_clear event.',
    );
  });

  it('names the sequence and topic in code spans in the prompt, and only the sequence, in double quotes, in a decline', async () => {
    const upstream = fakeUpstream();
    const gated = input({ topic: '_secret_', sequence_id: '__seq__' });

    const { message } = confirmRequest(
      await expectInputRequired(() =>
        ntfyManageMessage.handler(gated, createMockContext({ errors: ntfyManageMessage.errors })),
      ),
    );
    expect(message).toBe(
      'Delete ntfy notification `__seq__` on topic `_secret_` at `https://ntfy.test`? Subscribers receive a message_delete event.',
    );

    const err = (await Promise.resolve(
      ntfyManageMessage.handler(gated, await approvedCtx(gated, { action: 'decline' })),
    ).catch((e: unknown) => e)) as McpError;
    expect(err).toMatchObject({
      message: 'The delete of message "__seq__" was not confirmed, so nothing was sent to ntfy.',
      data: { reason: 'consent_declined' },
    });
    expect(renderedError(err.message)).toBe(
      'Error: The delete of message "__seq__" was not confirmed, so nothing was sent to ntfy.',
    );
    expect(upstream).not.toHaveBeenCalled();
  });

  it('carries out the operation once, on the round that redeems its own record', async () => {
    const upstream = fakeUpstream();

    const result = await ntfyManageMessage.handler(input(), await approvedCtx(input()));

    expect(upstream).toHaveBeenCalledOnce();
    expect(String(upstream.mock.calls[0]?.[0])).toBe('https://ntfy.test/alerts/seq_1');
    expect(upstream.mock.calls[0]?.[1]).toMatchObject({ method: 'DELETE' });
    expect(result.operation).toBe('delete');
  });

  it('carries out the operation for the same authenticated caller on both rounds', async () => {
    const upstream = fakeUpstream();

    await ntfyManageMessage.handler(input(), await approvedCtx(input(), ACCEPT, ALICE));

    expect(upstream).toHaveBeenCalledOnce();
  });

  it('asks again when a redeemed round is replayed, and sends nothing more', async () => {
    const upstream = fakeUpstream();
    const ctx = await approvedCtx(input());
    await ntfyManageMessage.handler(input(), ctx);
    const spent = ctx.inputs.state();

    const again = await expectInputRequired(() => ntfyManageMessage.handler(input(), ctx));

    expect(again.requestState).toEqual(expect.any(String));
    expect(again.requestState).not.toBe(spent);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('asks instead of acting on an accepted answer that nothing asked for', async () => {
    const upstream = fakeUpstream();
    const preAnswered = createMockContext({
      errors: ntfyManageMessage.errors,
      inputResponses: { confirm: ACCEPT },
    });

    const asked = await expectInputRequired(() => ntfyManageMessage.handler(input(), preAnswered));

    expect(asked.inputRequests?.confirm).toBeDefined();
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown id', '0b8f5a52-6a52-4c49-9b4b-6f5e6f0d2a11'],
    ['a malformed id', 'not-a-consent-id'],
    ['a path-shaped id', '../consent/x'],
    ['an id outside the storage key charset', 'a:b'],
    ['an empty id', ''],
  ])('asks again for %s, sending nothing', async (_label, requestState) => {
    const upstream = fakeUpstream();
    const ctx = await roundTwoCtx(requestState, null);

    await expectInputRequired(() => ntfyManageMessage.handler(input(), ctx));

    expect(upstream).not.toHaveBeenCalled();
  });

  it('asks again for a malformed id even when a matching record sits under it', async () => {
    const upstream = fakeUpstream();
    const { record } = await askFirst(input());
    const ctx = await roundTwoCtx('forged', record);

    await expectInputRequired(() => ntfyManageMessage.handler(input(), ctx));

    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ['another sequence_id', { sequence_id: 'seq_2' }],
    ['another topic', { topic: 'other' }],
    ['the other operation', { operation: 'clear' }],
    ['another ntfy server', { base_url: 'https://other.example.com' }],
  ])('asks again when the record was minted for %s', async (_label, overrides) => {
    const upstream = fakeUpstream();
    const { asked, record } = await askFirst(input());
    const ctx = await roundTwoCtx(asked.requestState, record);

    await expectInputRequired(() => ntfyManageMessage.handler(input(overrides), ctx));

    expect(upstream).not.toHaveBeenCalled();
  });

  it('asks again on a record minted by ntfy_publish_message', async () => {
    const upstream = fakeUpstream();
    const first = createMockContext({ errors: ntfyPublishMessage.errors });
    const asked = await expectInputRequired(() =>
      ntfyPublishMessage.handler(
        ntfyPublishMessage.input.parse({ topic: 'alerts', email: 'ops@example.com' }),
        first,
      ),
    );
    const record = await first.state.get(recordKey(asked.requestState));
    const ctx = await roundTwoCtx(asked.requestState, record);

    await expectInputRequired(() => ntfyManageMessage.handler(input(), ctx));

    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ['another client', { clientId: 'client-b', sub: 'alice', scopes: [] }],
    ['another subject', { clientId: 'client-a', sub: 'mallory', scopes: [] }],
    ['no authenticated caller', undefined],
  ])('asks again when a record minted for one caller is redeemed by %s', async (_label, auth) => {
    const upstream = fakeUpstream();
    const { asked, record } = await askFirst(input(), ALICE);
    const ctx = await roundTwoCtx(asked.requestState, record, ACCEPT, auth);

    await expectInputRequired(() => ntfyManageMessage.handler(input(), ctx));

    expect(upstream).not.toHaveBeenCalled();
  });

  it('lets the stored record expire, so a late answer asks again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const upstream = fakeUpstream();
    const first = createMockContext({ errors: ntfyManageMessage.errors });
    const asked = await expectInputRequired(() => ntfyManageMessage.handler(input(), first));
    expect(await first.state.get(recordKey(asked.requestState))).not.toBeNull();

    vi.advanceTimersByTime(60 * 60 * 1000);

    const record = await first.state.get(recordKey(asked.requestState));
    expect(record).toBeNull();
    const ctx = await roundTwoCtx(asked.requestState, record);
    await expectInputRequired(() => ntfyManageMessage.handler(input(), ctx));
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ['decline', { action: 'decline' }],
    ['cancel', { action: 'cancel' }],
    ['accept with confirm=false', { action: 'accept', content: { confirm: false } }],
    ['accept with a missing confirm', { action: 'accept', content: {} }],
    ['accept with a stringified boolean', { action: 'accept', content: { confirm: 'true' } }],
    ['accept with no content at all', { action: 'accept' }],
    ['a roots listing instead of an elicitation', { roots: [] }],
  ])(
    'fails with `consent_declined` on %s against its own record, without touching the upstream',
    async (_label, reply) => {
      const upstream = fakeUpstream();

      await expect(
        ntfyManageMessage.handler(input(), await approvedCtx(input(), reply)),
      ).rejects.toMatchObject({
        data: { reason: 'consent_declined' },
      });
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it('does not re-ask after a refusal — a declined round is a dead end', async () => {
    fakeUpstream();
    const declined = ntfyManageMessage.handler(
      input(),
      await approvedCtx(input(), { action: 'decline' }),
    );
    await expect(declined).rejects.toMatchObject({ data: { reason: 'consent_declined' } });
    await expect(declined).rejects.not.toMatchObject({ isInputRequiredSignal: true });
  });

  /**
   * #69: the prompt names the ntfy server the clear or delete goes to. That is
   * prompt text only: the record binds the request as it did before, so an
   * approval minted under the earlier wording still redeems.
   */
  describe('the server, named in the prompt (#69)', () => {
    beforeEach(() => {
      delete process.env.NTFY_SERVERS;
    });
    afterEach(() => {
      delete process.env.NTFY_SERVERS;
    });

    /** The prompt a first round asks with, on a fresh context. */
    async function promptFor(overrides: Record<string, unknown>): Promise<string> {
      const asked = await expectInputRequired(() =>
        ntfyManageMessage.handler(
          input(overrides),
          createMockContext({ errors: ntfyManageMessage.errors }),
        ),
      );
      return confirmRequest(asked).message;
    }

    /** For a server not built by `fakeUpstream()`: no request may go out on a round that asks. */
    const noUpstream = () =>
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));

    const ELSEWHERE = { sequence_id: 'seq1', base_url: 'https://other.example.org' } as const;

    /**
     * What the gate stored for a delete of `seq1` on `alerts` at
     * `https://other.example.org` before the prompt named the server: the hash
     * is the SHA-256 of
     * `{"base":"https://other.example.org","operation":"delete","sequence_id":"seq1","topic":"alerts"}`,
     * computed outside the gate.
     */
    const ELSEWHERE_RECORD = {
      operation: 'ntfy_manage_message:delete',
      clientId: '',
      subject: '',
      target: 'https://other.example.org/alerts/seq1',
      contentHash: 'b9cfa4ad8c8d5b400a422559007d8b43b0960ad9077ec33c8e83b654ebfdda91',
    };

    it('stores the same record for a delete on another server', async () => {
      fakeUpstream();
      const { record } = await askFirst(input(ELSEWHERE));
      expect(record).toEqual(ELSEWHERE_RECORD);
    });

    it('deletes on a record minted under the earlier wording', async () => {
      const upstream = fakeUpstream();
      const ctx = await roundTwoCtx('0b8f5a52-6a52-4c49-9b4b-6f5e6f0d2a11', ELSEWHERE_RECORD);

      await ntfyManageMessage.handler(input(ELSEWHERE), ctx);

      expect(upstream).toHaveBeenCalledOnce();
      expect(String(upstream.mock.calls[0]?.[0])).toBe('https://other.example.org/alerts/seq1');
    });

    it.each([
      [
        'delete',
        'Delete ntfy notification `seq1` on topic `alerts` at `https://ntfy.sh`? Subscribers receive a message_delete event.',
      ],
      [
        'clear',
        'Clear ntfy notification `seq1` on topic `alerts` at `https://ntfy.sh`? Subscribers receive a message_clear event.',
      ],
    ])(
      'names https://ntfy.sh in a %s prompt when NTFY_BASE_URL is unset and no `base_url` is sent',
      async (operation, expected) => {
        delete process.env.NTFY_BASE_URL;
        resetServerConfig();
        initNtfyService(getServerConfig());
        const upstream = noUpstream();

        expect(await promptFor({ sequence_id: 'seq1', operation })).toBe(expected);
        expect(upstream).not.toHaveBeenCalled();
      },
    );

    it('names a per-call server as sent, an empty userinfo and trailing slashes removed', async () => {
      fakeUpstream();
      expect(await promptFor({ base_url: 'https://@other.example.org//' })).toBe(
        'Delete ntfy notification `seq_1` on topic `alerts` at `https://other.example.org`? Subscribers receive a message_delete event.',
      );
    });

    it.each([
      [
        'delete',
        'Delete ntfy notification `seq1` on topic `alerts` at `https://ntf\u0443.sh` (host `xn--ntf-ffd.sh`)? Subscribers receive a message_delete event.',
      ],
      [
        'clear',
        'Clear ntfy notification `seq1` on topic `alerts` at `https://ntf\u0443.sh` (host `xn--ntf-ffd.sh`)? Subscribers receive a message_clear event.',
      ],
    ])(
      'names the ASCII host of a server written with a look-alike letter in a %s prompt (#70)',
      async (operation, expected) => {
        fakeUpstream();
        expect(
          await promptFor({ sequence_id: 'seq1', operation, base_url: 'https://ntf\u0443.sh' }),
        ).toBe(expected);
      },
    );

    it('tells apart registered servers that differ only by port, the first one the default', async () => {
      delete process.env.NTFY_BASE_URL;
      process.env.NTFY_SERVERS = JSON.stringify([
        { baseUrl: 'http://10.0.0.5:8080' },
        { baseUrl: 'http://10.0.0.5:8081' },
      ]);
      resetServerConfig();
      initNtfyService(getServerConfig());
      const upstream = noUpstream();

      expect(await promptFor({})).toBe(
        'Delete ntfy notification `seq_1` on topic `alerts` at `http://10.0.0.5:8080`? Subscribers receive a message_delete event.',
      );
      expect(await promptFor({ base_url: 'http://10.0.0.5:8081' })).toBe(
        'Delete ntfy notification `seq_1` on topic `alerts` at `http://10.0.0.5:8081`? Subscribers receive a message_delete event.',
      );
      expect(upstream).not.toHaveBeenCalled();
    });

    it('keeps a `base_url` with a right-to-left override in its path in one code span, on one line', async () => {
      fakeUpstream();

      const message = await promptFor({ base_url: 'https://ntfy.example.com/\u{202E}moc.live' });

      expect(message).toBe(
        'Delete ntfy notification `seq_1` on topic `alerts` at `https://ntfy.example.com/\\u{202E}moc.live`? Subscribers receive a message_delete event.',
      );
      expect(message).not.toMatch(/[\r\n\p{Zl}\p{Zp}\p{Cf}]/u);
      expect(readCommonMark(message)).toBe(
        'Delete ntfy notification ⟨code_inline:seq_1⟩ on topic ⟨code_inline:alerts⟩ at ⟨code_inline:https://ntfy.example.com/\\u{202E}moc.live⟩? Subscribers receive a message_delete event.',
      );
    });

    it('points a declined call at the server as well as the message, since the prompt names both', () => {
      // The framework puts the declared entry's recovery on the wire for this reason.
      const recovery = ntfyManageMessage.errors?.find(
        (e) => e.reason === 'consent_declined',
      )?.recovery;
      expect(recovery).toContain('`base_url`');
      expect(recovery).toContain('`sequence_id`');
    });
  });
});

describe("ntfyManageMessage reports ntfy's quota (#60)", () => {
  beforeEach(() => {
    resetServerConfig();
    resetNtfyService();
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.NTFY_BASE_URL = 'https://ntfy.test';
  });
  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    resetServerConfig();
    resetNtfyService();
    vi.restoreAllMocks();
  });

  const QUOTA = {
    messages: { limit: 250, remaining: 245, resetsInSeconds: 50740 },
    requests: { limit: 60, remaining: 57, nextRequestInSeconds: 4 },
  };

  it.each([
    ['a clear whose reply reported both policies', 'clear', 'message_clear', QUOTA],
    ['a delete whose reply reported both policies', 'delete', 'message_delete', QUOTA],
    // ntfy before v2.37.0, or an exempt visitor: absent, never zero.
    ['a delete whose reply reported none', 'delete', 'message_delete', undefined],
  ] as const)('%s carries exactly the quota reported', async (_label, operation, event, quota) => {
    const svc = freshService();
    vi.spyOn(svc, 'manage').mockResolvedValue({
      envelope: { id: 'evt_1', time: 1700000000, event, topic: 'alerts', sequence_id: 'seq_1' },
      // A copy, so the assertion below compares against an object the handler never held.
      ...(quota ? { quota: structuredClone(quota) } : {}),
    });
    const input = ntfyManageMessage.input.parse({
      topic: 'alerts',
      sequence_id: 'seq_1',
      operation,
    });
    const ctx = await approvedCtx(input);

    await ntfyManageMessage.handler(input, ctx);

    if (quota) expect(getEnrichment(ctx).quota).toEqual(quota);
    else expect(getEnrichment(ctx)).not.toHaveProperty('quota');
  });

  it('renders the quota as the `**Quota:**` line of `content[]`, with the numbers `structuredContent` carries', async () => {
    freshService();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (new URL(String(url)).hostname !== 'ntfy.test') throw new Error(`Unmocked fetch: ${url}`);
      return new Response(
        JSON.stringify({
          id: 'evt_1',
          time: 1700000000,
          event: 'message_clear',
          topic: 'alerts',
          sequence_id: 'seq_1',
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'ratelimit-policy': '"requests";q=60;w=300, "messages";q=250;w=86400',
            ratelimit: '"requests";r=57;t=4, "messages";r=245;t=50740',
          },
        },
      );
    });
    const args = { topic: 'alerts', sequence_id: 'seq_1', operation: 'clear' } as const;
    const { asked, record } = await askFirst(ntfyManageMessage.input.parse(args));

    /**
     * `runToolContract` builds a context of its own, whose `ctx.state` starts
     * empty, so the record round one stored is put there before the real
     * handler redeems it — as a retried call finds it on a running server.
     * Everything else is the definition as declared, its trailer included.
     */
    const result = await runToolContract(
      {
        ...ntfyManageMessage,
        handler: async (input: ManageInput, ctx: HandlerCtx) => {
          await ctx.state.set(recordKey(asked.requestState), record);
          return ntfyManageMessage.handler(input, ctx);
        },
      },
      args,
      { context: { requestState: asked.requestState, inputResponses: { confirm: ACCEPT } } },
    );

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { quota?: unknown }).quota).toEqual({
      messages: { limit: 250, remaining: 245, resetsInSeconds: 50740 },
      requests: { limit: 60, remaining: 57, nextRequestInSeconds: 4 },
    });
    const text = result.content.map((block) => (block as { text?: string }).text ?? '').join('');
    expect(text).toContain(
      '**Quota:** messages 245 of 250 left, resets in 50740 s · requests 57 of 60 left, one more in 4 s',
    );
  });
});
