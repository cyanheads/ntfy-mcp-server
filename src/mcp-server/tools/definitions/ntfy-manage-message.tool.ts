/**
 * @fileoverview `ntfy_manage_message` — clears or deletes a previously-sent
 * notification by `sequence_id`. Append-only: the original message stays in
 * cache; subscribers receive a `message_clear` or `message_delete` event and
 * update the notification accordingly. Both operations pass through a
 * user-confirmation gate: the first call returns an input request, and the
 * clear/delete only fires on the retried call whose approval redeems the
 * consent record that request stored for this exact server, topic, message,
 * and operation. A clear or delete reports the rate limits ntfy's reply carried
 * as the `quota` enrichment. The prompt names the ntfy server as the resolved
 * base URL, whole, through `promptTarget()`; it and `format()` render every
 * topic, sequence ID, and event ID through `literal()`, so each reads as
 * literal text. Failure messages quote a `sequence_id` in double quotes as
 * plain text, since the framework escapes Markdown in them, and never name the
 * topic.
 * @module mcp-server/tools/definitions/ntfy-manage-message.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';

import { getServerConfig } from '@/config/server-config.js';
import { confirmAction } from '@/mcp-server/tools/utils/confirm-action.js';
import { literal, promptTarget } from '@/mcp-server/tools/utils/markdown-literal.js';
import { quotaEnrichment, renderQuota } from '@/mcp-server/tools/utils/quota-enrichment.js';
import {
  BASE_URL_HINT,
  BASE_URL_PATTERN,
  normalizeBaseOverride,
} from '@/services/ntfy/base-url-guard.js';
import {
  getCode,
  getMessage,
  isAuthRejection,
  isNotFoundCode,
  isRateLimitedCode,
  isUpstreamMalformed,
  isUpstreamUnreachable,
  rateLimitedData,
  unreachableWaitData,
} from '@/services/ntfy/error-classifier.js';
import { getNtfyService } from '@/services/ntfy/ntfy-service.js';
import type { NtfyManageResponse, NtfyReply } from '@/services/ntfy/types.js';

const TOPIC_REGEX = /^[a-zA-Z0-9_-]+$/;
const SEQUENCE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

const InputSchema = z.object({
  topic: z
    .string()
    .min(1)
    .max(64)
    .regex(TOPIC_REGEX)
    .optional()
    .describe('Topic the message was published to. Required unless NTFY_DEFAULT_TOPIC is set.'),
  sequence_id: z
    .string()
    .regex(SEQUENCE_ID_REGEX)
    .describe(
      'Identifier of the previously-published message. Same value used as `sequence_id` on `ntfy_publish_message`. 1–64 chars, `[a-zA-Z0-9_-]`.',
    ),
  operation: z
    .enum(['clear', 'delete'])
    .describe(
      'What to do: `clear` marks the notification read & dismisses it (subscribers see `message_clear`); `delete` removes it from the drawer (subscribers see `message_delete`). Safe to re-issue — the original message stays in cache, but a fresh event is emitted to subscribers each call.',
    ),
  base_url: z
    .string()
    .regex(BASE_URL_PATTERN, BASE_URL_HINT)
    .optional()
    .describe(
      'Override the configured `NTFY_BASE_URL` for this call — an absolute `http(s)://` URL. Server-configured auth credentials are forwarded only when the override matches a registered server (`NTFY_BASE_URL` or an `NTFY_SERVERS` entry); otherwise the request goes out unauthenticated.',
    ),
});

const OutputSchema = z.object({
  event_id: z
    .string()
    .describe(
      'Server-assigned ID of the emitted `message_clear` / `message_delete` event — distinct from the original message `sequence_id` it references.',
    ),
  topic: z.string().describe('Topic the event was emitted on.'),
  sequence_id: z.string().describe('Sequence ID of the original message the event references.'),
  operation: z.enum(['clear', 'delete']).describe('Echo of the requested operation.'),
  time: z.string().describe('ISO 8601 timestamp when ntfy emitted the event.'),
});

export const ntfyManageMessage = tool('ntfy_manage_message', {
  description:
    'Clear (mark read & dismiss) or delete a previously-sent ntfy notification by `sequence_id`. Append-only: the original message stays in cache and a `message_clear`/`message_delete` event is emitted to subscribers. Re-issuing the same operation is safe — message state does not change, but a fresh event fires each time. ntfy.sh accepts unknown sequence IDs without error; stricter ntfy variants surface a `not_found` failure. The first call always asks the user to confirm the ntfy server, topic, `sequence_id`, and operation and comes back requesting that input rather than a result; reissue the same call with the answer attached to carry it out. Declining fails the call with `consent_declined`.',
  // Not idempotent: message state settles after one call, but every call
  // appends a fresh event that is delivered, cached, and counted against quota.
  annotations: {
    destructiveHint: true,
    openWorldHint: true,
  },
  input: InputSchema,
  output: OutputSchema,
  enrichment: { quota: quotaEnrichment },
  enrichmentTrailer: { quota: { render: renderQuota } },

  errors: [
    {
      reason: 'consent_declined',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The user was asked to confirm the clear/delete and declined, cancelled, or answered with a payload that did not parse.',
      severity: 'notice',
      recovery:
        'Check with the user which server and message they meant, then reissue the call with the corrected `base_url`, `topic`, or `sequence_id` — do not retry the same arguments unchanged.',
    },
    {
      reason: 'forbidden_topic',
      code: JsonRpcErrorCode.Forbidden,
      when: 'ntfy refused access to the topic with its own 401 or 403 error: the topic needs credentials this server did not send, or the ones it sent lack access.',
      recovery:
        'Try an unprotected topic instead; if this topic must stay protected, ask the operator to configure ntfy auth (`NTFY_AUTH_TOKEN`, or `NTFY_AUTH_USERNAME` + `NTFY_AUTH_PASSWORD`, or per-host entries in `NTFY_SERVERS`) before retrying.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Stricter ntfy variants returned 404 because the sequence_id was never published to this topic, or the cache window has elapsed; ntfy.sh accepts unknown sequences without error.',
      recovery:
        'Confirm the topic and `sequence_id` were correct (call `ntfy_fetch_messages` to inspect what is still cached), or accept that the message has aged out (default cache window is 12h).',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ntfy answered 429 and was still answering it when retries ran out.',
      retryable: true,
      recovery:
        "Wait for ntfy's rate-limit window to pass before reissuing the clear or delete — `retryAfter` seconds when the error carries it. A request-rate limit (`too many requests`) clears within minutes; a daily quota (`daily … reached`) resets within 24 hours.",
    },
    {
      reason: 'upstream_unreachable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'A DNS, connection, or network failure or a 5xx answer that outlasted the retries, no complete answer within the call deadline, or a 5xx whose `Retry-After` is longer than the call can wait.',
      retryable: true,
      recovery:
        'When the error carries `retryAfter`, the ntfy server is answering and asked for that wait: reissue the clear or delete once it has passed. Otherwise verify the configured `NTFY_BASE_URL` (or per-call `base_url`) resolves and is reachable; check network connectivity, then retry.',
    },
    {
      reason: 'upstream_malformed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The server answered the clear or delete with a 2xx success but a reply that is not an ntfy event (an empty body, an HTML page, JSON without ntfy's message fields or the `sequence_id`) or that could not be read in full (the connection reset, or a timeout or the call deadline cut it off). Not retried, since the event may already be out.",
      retryable: false,
      thrownBy: 'service',
      recovery:
        'The clear or delete may already have taken effect — call `ntfy_fetch_messages` on the topic, with the same `base_url` this call used, and look for a `message_clear` / `message_delete` event carrying this `sequence_id` before reissuing it. If `base_url` (or the configured `NTFY_BASE_URL`) does not point at an ntfy server, correct it first.',
    },
    {
      reason: 'not_ntfy_endpoint',
      code: JsonRpcErrorCode.NotFound,
      when: "The clear or delete did not reach an ntfy topic route: a non-2xx answer other than a 404 without ntfy's JSON error envelope, on a status no other reason covers (such as a 405 or 501, or a 401 or 403 without the envelope). Every 404 is `not_found`, with the envelope or without it. The code stays the one the HTTP status maps to",
      retryable: false,
      thrownBy: 'service',
      recovery:
        'Check that `base_url` (or the configured `NTFY_BASE_URL`) is the root URL of an ntfy server, not a page under it, and that no proxy in front of it refused the request, then reissue the clear or delete.',
    },
  ],

  async handler(input, ctx) {
    const cfg = getServerConfig();
    const topic = input.topic ?? cfg.defaultTopic;
    if (!topic) {
      throw validationError('Topic is required when NTFY_DEFAULT_TOPIC is unset.', {
        recovery: {
          hint: 'Pass a `topic` argument or configure NTFY_DEFAULT_TOPIC on the server.',
        },
      });
    }

    const overrideBase = normalizeBaseOverride(input.base_url);
    const base = overrideBase ?? getNtfyService().baseUrl;

    const consent = await confirmAction(ctx, {
      operation: `ntfy_manage_message:${input.operation}`,
      target: `${base}/${topic}/${input.sequence_id}`,
      request: { base, topic, sequence_id: input.sequence_id, operation: input.operation },
      message: `${input.operation === 'clear' ? 'Clear' : 'Delete'} ntfy notification ${literal(input.sequence_id)} on topic ${literal(topic)} at ${promptTarget(base)}? Subscribers receive a message_${input.operation} event.`,
    });
    if (consent === 'declined') {
      throw ctx.fail(
        'consent_declined',
        `The ${input.operation} of message "${input.sequence_id}" was not confirmed, so nothing was sent to ntfy.`,
      );
    }

    let reply: NtfyReply<NtfyManageResponse>;
    try {
      reply = await getNtfyService().manage(topic, input.sequence_id, input.operation, {
        baseUrl: overrideBase,
        signal: ctx.signal,
      });
    } catch (err) {
      // Already carries its declared reason; the unreachable branch below would
      // claim it once the call deadline has marked it `(failed after N attempts)`.
      if (isUpstreamMalformed(err)) throw err;
      const code = getCode(err);
      const msg = getMessage(err);
      if (isAuthRejection(err)) {
        throw ctx.fail('forbidden_topic', msg || 'ntfy refused access to the topic.');
      }
      if (isNotFoundCode(code)) {
        throw ctx.fail(
          'not_found',
          msg || `No cached message "${input.sequence_id}" on the topic.`,
        );
      }
      if (isRateLimitedCode(code)) {
        throw ctx.fail(
          'rate_limited',
          msg || 'ntfy returned 429 after retries.',
          rateLimitedData(err),
        );
      }
      if (isUpstreamUnreachable(err)) {
        throw ctx.fail(
          'upstream_unreachable',
          msg || 'ntfy server is unreachable.',
          unreachableWaitData(err, 'reissue the clear or delete'),
          { cause: err },
        );
      }
      throw err;
    }
    const { envelope: response, quota } = reply;
    // An unreported quota stays absent: `ctx.enrich({ quota: undefined })` would render.
    if (quota) ctx.enrich({ quota });

    ctx.log.info('Managed ntfy message', {
      eventId: response.id,
      operation: input.operation,
    });

    return {
      event_id: response.id,
      topic: response.topic,
      sequence_id: response.sequence_id,
      operation: input.operation,
      time: new Date(response.time * 1000).toISOString(),
    };
  },

  format(result) {
    const verb = result.operation === 'clear' ? 'cleared' : 'deleted';
    const lines = [
      `**${verb.toUpperCase()}** sequence ${literal(result.sequence_id)} on topic ${literal(result.topic)}`,
      `Event ID: ${literal(result.event_id)}`,
      `Operation: ${result.operation}`,
      `Time: ${result.time}`,
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
