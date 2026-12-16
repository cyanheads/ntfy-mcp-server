/**
 * @fileoverview `ntfy_fetch_messages` — polls cached messages from one or more
 * ntfy topics with optional filters. One poll of the upstream
 * `<topic>/json?poll=1` endpoint; the response is parsed line-by-line and
 * filtered to drop transport frames (`open`, `keepalive`). With
 * `wait_seconds`, a poll that matched nothing (no `id`, no `cursor`) is
 * followed by ntfy's JSON stream with the same query, held until the first
 * row arrives, the wait runs out, or the stream fails — each outcome a
 * result with its own notice and `waitedSeconds`, and only the caller's
 * cancellation an error. Blank and
 * whitespace-only `since` and filter values are resolved as unset before the
 * query is built. Over-limit windows keep the newest `limit` messages, and a
 * message-ID `cursor`, resolved inside the fetched window, pages through the
 * rest oldest-first; under a duration `since` the cursor also carries the
 * walk's window start, so its pages poll from a bound that does not move. A
 * repeated message ID is kept once. A call pinned to one message by `id`
 * returns that body untruncated. The resolved topic/since, returned and window
 * counts, the continuation cursor, truncation flags, active filters, and empty/truncated
 * guidance ride the `enrichment` block so they reach both `structuredContent`
 * and `content[]` without a `format()` entry. A poll body that is not ntfy's
 * JSON message stream fails as `upstream_malformed`. Every ntfy- or
 * caller-supplied string reaches `content[]` as a code span or fence, so it
 * renders as literal text — except in a failure message, which quotes it in
 * double quotes as plain text, since the framework escapes Markdown there; a
 * body ntfy marks `text/markdown` is flagged `markdown: true` and fenced as
 * `markdown`.
 * @module mcp-server/tools/definitions/ntfy-fetch-messages.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';

import { getServerConfig } from '@/config/server-config.js';
import { clampLimit, limitSchema } from '@/mcp-server/tools/utils/limit-clamp.js';
import { literal, literalBlock } from '@/mcp-server/tools/utils/markdown-literal.js';
import { present } from '@/mcp-server/tools/utils/present.js';
import {
  BASE_URL_HINT,
  BASE_URL_PATTERN,
  normalizeBaseOverride,
} from '@/services/ntfy/base-url-guard.js';
import {
  getCode,
  getMessage,
  isAuthRejection,
  isInvalidSinceRejection,
  isRateLimitedCode,
  isUpstreamMalformed,
  isUpstreamUnreachable,
  rateLimitedData,
  unreachableWaitData,
} from '@/services/ntfy/error-classifier.js';
import { MESSAGE_TRUNCATE_AT, shapeMessage } from '@/services/ntfy/message-shape.js';
import { CALL_DEADLINE_MS, getNtfyService, MAX_OPEN_WAITS } from '@/services/ntfy/ntfy-service.js';
import type {
  NtfyFetchParams,
  NtfyFetchResult,
  NtfyWaitResult,
  Priority,
} from '@/services/ntfy/types.js';

/**
 * Comma-separated topics, each 1–64 characters — ntfy's own per-topic limit,
 * which this server's other topic inputs enforce with `.max(64)`. The cap
 * lives in the pattern because it applies per topic and `tools/list`
 * advertises the pattern; the topic count stays uncapped, since ntfy servers
 * before v2.33.0 answer lists longer than the 150 topics later ones allow.
 */
const TOPIC_LIST_REGEX = /^[a-zA-Z0-9_-]{1,64}(?:,[a-zA-Z0-9_-]{1,64})*$/;
const TOPIC_LIST_ERROR =
  'Each comma-separated topic must be 1 to 64 characters of letters, digits, underscore, or hyphen.';
const DEFAULT_SINCE = '10m';
const TOOL_NAME = 'ntfy_fetch_messages';
const DEFAULT_LIMIT = 20;
/**
 * Messages one call returns. Under `NTFY_CLAMP_LIMITS` (the default) a larger
 * `limit` is served as this and, when more remain, the notice names both
 * values; with it off, the schema rejects a larger value.
 */
const MAX_LIMIT = 100;
/**
 * Seconds one call waits. Under `NTFY_CLAMP_LIMITS` a larger `wait_seconds` is
 * served as this, with a notice; with it off, the schema rejects a larger
 * value. The call's 50 s deadline can shorten the wait further.
 */
const WAIT_CAP_SECONDS = 40;

/**
 * ntfy reads `since` in this order: keyword, 12-character message ID, Unix
 * timestamp, then a Go `time.ParseDuration` string. Only the duration is
 * measured from ntfy's "now", so only its lower bound moves between calls.
 * Each number has one parse (`\d+(?:\.\d*)?`, never `\d+\.?\d*`), so a
 * caller's `since` that nearly matches cannot backtrack exponentially.
 */
const MESSAGE_ID = /^[A-Za-z0-9]{12}$/;
const GO_DURATION = /^[-+]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|μs|ms|s|m|h))+$/;

/**
 * Whether ntfy reads `since` as a Go duration, which it measures from its own
 * clock. Runs on caller-supplied text of any length, in time linear in it.
 */
export function isDuration(since: string): boolean {
  return !MESSAGE_ID.test(since) && GO_DURATION.test(since);
}

/**
 * Whether ntfy opens the window ahead of its own clock: it reads a duration as
 * now minus that duration, so a negative one is a time still to come. No unit
 * holds a digit, so any 1–9 makes the duration nonzero; `-0s` is now.
 */
function isAheadOfNow(since: string): boolean {
  return since.startsWith('-') && isDuration(since) && /[1-9]/.test(since);
}

/**
 * A `since` ntfy reads as Unix seconds: Go's `strconv.ParseInt` takes an
 * optional sign and any leading zeros, so `+10` and `0001794636450` are
 * timestamps. One parse per input — the sign at most once, then one digit run
 * to the anchor — so a caller's `since` scans in linear time. Twelve digits
 * exactly are the exception: ntfy tests for a message ID first.
 */
const UNIX_SECONDS = /^[-+]?\d+$/;
const DIGIT_MESSAGE_ID = /^\d{12}$/;
/**
 * No message reaches this `time`: ntfy stamps a message when it accepts it, or
 * schedules it at most `MessageDelayMax` (a Go duration, under 300 years)
 * ahead. A 13-digit millisecond timestamp is the usual way to get here.
 */
const SINCE_SECONDS_CEILING = 1e12;
/** 2001-09-09T01:46:40Z: an all-digit `since` below it predates ntfy, and is usually a duration missing its unit. */
const SINCE_SECONDS_FLOOR = 1e9;

/** Milliseconds as seconds to one decimal place, as `waitedSeconds` reports them. */
function seconds(ms: number): number {
  return Math.round(ms / 100) / 10;
}

/** The ISO instant of Unix `seconds`, or `undefined` past the range a `Date` holds. */
function unixInstant(seconds: number): string | undefined {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().replace('.000Z', 'Z');
}

/**
 * A cursor names the message a page starts at. Under a duration `since` it also
 * carries the walk's window start — `<id>@<unix seconds>`, the oldest `time` in
 * the window the walk began from — so a cursor call can poll from that fixed
 * point instead of a duration that has since moved past the cursor's message.
 * The time comes off ntfy's own messages, so no clock but ntfy's is involved.
 */
interface Cursor {
  id: string;
  start?: number;
}

function parseCursor(cursor: string): Cursor {
  const at = cursor.lastIndexOf('@');
  const start = cursor.slice(at + 1);
  return at > 0 && /^\d+$/.test(start)
    ? { id: cursor.slice(0, at), start: Number(start) }
    : { id: cursor };
}

function formatCursor(id: string, start: number | undefined): string {
  return start === undefined ? id : `${id}@${start}`;
}

const PRIORITY_ERROR = 'Priority must be a whole number from 1 (min) to 5 (max/urgent).';
/**
 * One constrained JSON-Schema node (`{ type: 'integer', minimum: 1, maximum: 5 }`)
 * rather than a five-branch `anyOf` of consts, so a bad value fails with the
 * single message above instead of an `invalid_union` dump naming every branch.
 * The 1–5 domain is enforced here; `Priority` narrows it back at the service
 * boundary.
 */
const PrioritySchema = z
  .int({ error: PRIORITY_ERROR })
  .min(1, PRIORITY_ERROR)
  .max(5, PRIORITY_ERROR);

const ActionIdSchema = z
  .string()
  .optional()
  .describe(
    'ID ntfy assigned this button when the message was published; absent when ntfy sent none.',
  );

const ActionReadbackSchema = z
  .discriminatedUnion('action', [
    z
      .object({
        action: z.literal('view').describe('Discriminator — `view`.'),
        label: z.string().describe('Button label.'),
        url: z.string().describe('URL opened on tap.'),
        clear: z.boolean().optional().describe('Whether the notification dismisses on tap.'),
        id: ActionIdSchema,
      })
      .describe('Open a URL or app on tap.'),
    z
      .object({
        action: z.literal('broadcast').describe('Discriminator — `broadcast`.'),
        label: z.string().describe('Button label.'),
        intent: z.string().optional().describe('Android intent name.'),
        extras: z
          .record(z.string(), z.string())
          .optional()
          .describe('String extras passed alongside the broadcast.'),
        clear: z.boolean().optional().describe('Whether the notification dismisses on tap.'),
        id: ActionIdSchema,
      })
      .describe('Send an Android broadcast intent on tap.'),
    z
      .object({
        action: z.literal('http').describe('Discriminator — `http`.'),
        label: z.string().describe('Button label.'),
        url: z.string().describe('URL the request goes to.'),
        method: z.string().optional().describe('HTTP method (defaults POST upstream).'),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe('Headers attached to the request.'),
        body: z.string().optional().describe('Request body.'),
        clear: z
          .boolean()
          .optional()
          .describe('Whether the notification dismisses when the request succeeds.'),
        id: ActionIdSchema,
      })
      .describe('Fire an HTTP request on tap.'),
    z
      .object({
        action: z.literal('copy').describe('Discriminator — `copy`.'),
        label: z.string().describe('Button label.'),
        value: z.string().describe('Value copied to the device clipboard on tap.'),
        clear: z.boolean().optional().describe('Whether the notification dismisses on tap.'),
        id: ActionIdSchema,
      })
      .describe('Copy a value to the clipboard on tap.'),
  ])
  .describe(
    'Action button echoed by ntfy. Discriminated by `action` (`view`, `broadcast`, `http`, `copy`).',
  );

const AttachmentSchema = z
  .object({
    name: z.string().describe('Attachment display filename.'),
    url: z.string().describe('Attachment URL.'),
    type: z.string().optional().describe('Mime type — present only when ntfy hosted the upload.'),
    size: z.number().optional().describe('Attachment size in bytes.'),
    expires: z.number().optional().describe('Unix seconds when the hosted attachment ages out.'),
  })
  .describe('Attachment metadata; absent when the message had no attachment.');

const InputSchema = z.object({
  topic: z
    .string()
    .min(1)
    .regex(TOPIC_LIST_REGEX, TOPIC_LIST_ERROR)
    .optional()
    .describe(
      'Single topic or comma-separated list (e.g., `alerts` or `alerts,backups,phil_alerts`), each topic 1–64 characters of `[a-zA-Z0-9_-]`. Required unless `NTFY_DEFAULT_TOPIC` is set.',
    ),
  since: z
    .string()
    .default(DEFAULT_SINCE)
    .describe(
      "Lower bound of the window. Default `10m`, tighter than ntfy's default to keep the common 'did my recent notification land?' lookup cheap. Accepts a duration in seconds, minutes, or hours (`30s`, `10m`, `2h`, `24h`; a negative `-10m` is ten minutes from now, a window of only the delayed messages due after that, which need `scheduled: true`), a Unix timestamp in seconds (`1794577386`; a millisecond value is rejected, and a bare `10` means 1970, not ten minutes), the keywords `all` (every cached message — up to ~12h on ntfy.sh) or `latest` (most recent only), or a message ID, which returns the messages after that one and any published earlier in the same second (ntfy keeps time in whole seconds) — an ID ntfy no longer holds returns the whole cache rather than an error, and one published so recently that ntfy has not stored it yet can return older messages, up to the whole cache. To page through a window larger than one call returns, use `cursor`, not `since`; keep `since` the same on every page, even a duration — the cursor holds the window where the walk began.",
    ),
  scheduled: z
    .boolean()
    .default(false)
    .describe(
      'Include delayed messages ntfy has not delivered yet; a row still queued comes back with `scheduled: true`.',
    ),
  priority: z
    .array(PrioritySchema.describe('Single priority value (1=min, 5=max).'))
    .optional()
    .describe('Match any priority in the list (logical OR). Empty/omitted matches all priorities.'),
  tags: z
    .array(z.string().min(1))
    .optional()
    .describe(
      'Match all tags in the list (logical AND). Empty/omitted matches all messages regardless of tags.',
    ),
  id: z
    .string()
    .optional()
    .describe(
      'Exact-match a single message ID. Pinning one message this way also returns its body in full — the cap of ~500 UTF-16 code units that applies to list results is lifted. `since` still bounds which cached messages are searched, so widen it when the target is older than the default window.',
    ),
  title: z.string().optional().describe('Exact-match against the title string.'),
  message: z.string().optional().describe('Exact-match against the message body.'),
  limit: limitSchema({
    cap: MAX_LIMIT,
    defaultLimit: DEFAULT_LIMIT,
    describe: (capRule) =>
      `Client-side cap on returned messages. Default ${DEFAULT_LIMIT}. ${capRule} Without \`cursor\`, the newest \`limit\` of the window are returned (listed oldest-first); with \`cursor\`, up to \`limit\` starting at the cursor message. \`truncated\` and \`nextCursor\` say when more remain.`,
  }),
  cursor: z
    .string()
    .optional()
    .describe(
      "Continue a paged read: pass the previous response's `nextCursor` verbatim, with the same `topic`, `since`, and filters. Returns up to `limit` messages starting at that message (inclusive), oldest-first, and a new `nextCursor` while more remain. Under a duration `since` (`10m`, `2h`), the cursor also holds the window where the walk began, so later pages stay reachable after the duration's lower bound has moved past the first messages. Omit it to get the newest messages of the window.",
    ),
  // No schema maximum by default: a larger value is served as the cap (NTFY_CLAMP_LIMITS).
  wait_seconds: limitSchema({
    cap: WAIT_CAP_SECONDS,
    defaultLimit: 0,
    min: 0,
    capRules: {
      clamping: `One call waits at most ${WAIT_CAP_SECONDS} s; a larger value is served as ${WAIT_CAP_SECONDS}, with a notice.`,
      strict: `At most ${WAIT_CAP_SECONDS}.`,
    },
    describe: (capRule) =>
      `Seconds to wait when the poll matches nothing: the call holds ntfy's stream open and returns the first matching message to arrive, or an empty result once the time is up. Default 0, no wait. ${capRule} Keep it under your client's tool-call timeout (60 s by default in MCP SDK clients). The poll runs first, so to wait for something newer than a message already in the window, your own question included, pass that message's \`id\` as \`since\`; a row whose \`time\` equals that message's may have been published just before it. Each wait holds one of ntfy's per-visitor open-subscription slots (30 by default), which every client behind this server's address shares. Ignored when \`id\` is set.`,
  }),
  base_url: z
    .string()
    .regex(BASE_URL_PATTERN, BASE_URL_HINT)
    .optional()
    .describe(
      'Override `NTFY_BASE_URL` for this call — an absolute `http(s)://` URL. Server-configured auth credentials are forwarded only when the override matches a registered server (`NTFY_BASE_URL` or an `NTFY_SERVERS` entry); otherwise the request goes out unauthenticated.',
    ),
});

const MessageSchema = z
  .object({
    id: z
      .string()
      .describe(
        "Message ID — pass back as `id` to fetch this message with its whole body. To update, clear, or delete the notification it belongs to, pass this row's `sequence_id` when it has one (update, clear, and delete rows do, and so does a first publish that chose its own), otherwise this `id`. To page through a window, pass the `nextCursor` enrichment value as `cursor`.",
      ),
    time: z
      .string()
      .describe(
        'ISO 8601 timestamp: when ntfy accepted an immediate publish, or the scheduled delivery time of a delayed one, which ntfy keeps after delivery.',
      ),
    scheduled: z
      .boolean()
      .optional()
      .describe(
        "True when the call set `scheduled: true` and this row's `time` is later than ntfy's clock at this response (the poll's `Date` header — after a wait, the stream's `open` line — or this server's clock when that is missing or unparseable): the message is still queued for later delivery. Absent otherwise. It compares `time`, not ntfy's delivery state, so a message whose time passed seconds ago can still be queued until ntfy's next scheduler run (every 10 s by default) and carries no flag.",
      ),
    event: z
      .enum(['message', 'message_clear', 'message_delete', 'poll_request'])
      .describe('Event type.'),
    topic: z.string().describe('Topic the message was published to.'),
    expires: z
      .string()
      .optional()
      .describe('ISO 8601 timestamp when the message ages out of cache.'),
    sequence_id: z
      .string()
      .optional()
      .describe(
        "The notification's sequence ID: set whenever the publish carried a `sequence_id` — every update, and a first publish that chose one — and on clear/delete events, naming the notification they act on. Absent on a first publish that chose none, whose sequence ID is its own `id`.",
      ),
    title: z.string().optional().describe('Notification title; absent when no title was set.'),
    message: z
      .string()
      .optional()
      .describe(
        `Notification body. Truncated client-side to ~${MESSAGE_TRUNCATE_AT} UTF-16 code units, cut on a code-point boundary; see \`messageTruncated\` for the count dropped. Returned whole when the call pinned a single message via \`id\`. Absent on clear/delete events.`,
      ),
    messageTruncated: z
      .number()
      .optional()
      .describe(
        "Count of UTF-16 code units dropped from `message` — a character outside the Basic Multilingual Plane, such as most emoji, counts as 2. To read the whole body, call this tool again with `id` set to this message's `id` and a `since` window that still covers it — a single-message fetch skips truncation. Absent when the full body fit within the cap or truncation was skipped.",
      ),
    markdown: z
      .boolean()
      .optional()
      .describe(
        'True when the message was published as Markdown, so `message` is Markdown source; absent for plain text.',
      ),
    encoding: z
      .string()
      .optional()
      .describe(
        '`base64` when ntfy stored a body that was not UTF-8 text (a UnifiedPush publish of binary data), so `message` is the base64 of those bytes rather than readable text; absent for a text body.',
      ),
    priority: PrioritySchema.optional().describe(
      'Notification priority as published; absent when the publish set none, which ntfy delivers at the default (3). An explicit 3 is returned as 3.',
    ),
    tags: z
      .array(z.string())
      .optional()
      .describe('Tags applied to the notification; absent when none.'),
    click: z.string().optional().describe('Click URL; absent when no click action was set.'),
    icon: z
      .string()
      .optional()
      .describe(
        'Icon URL shown with the notification, exactly as ntfy returned it; absent when no icon was set. An update replaces the whole notification, so pass this as `icon` to `ntfy_publish_message` to keep the icon.',
      ),
    actions: z
      .array(ActionReadbackSchema)
      .optional()
      .describe(
        'Action buttons echoed by ntfy. Discriminated by `action`. Absent when no actions were set.',
      ),
    attachment: AttachmentSchema.optional(),
  })
  .describe('A single cached ntfy message envelope.');

const FilterEchoSchema = z
  .object({
    priority: z
      .array(PrioritySchema.describe('Single priority value (1=min, 5=max).'))
      .optional()
      .describe('Echo of the input priority filter; absent when not set.'),
    tags: z
      .array(z.string())
      .optional()
      .describe('Echo of the input tag filter; absent when not set.'),
    id: z.string().optional().describe('Echo of the input id filter; absent when not set.'),
    title: z.string().optional().describe('Echo of the input title filter; absent when not set.'),
    message: z
      .string()
      .optional()
      .describe('Echo of the input message filter; absent when not set.'),
  })
  .describe('Echo of the active filter inputs the server applied.');

const OutputSchema = z.object({
  messages: z
    .array(MessageSchema)
    .describe(
      'Cached messages matching the filters, oldest-first (chronological order from ntfy).',
    ),
});

type Input = z.infer<typeof InputSchema>;
type Output = z.infer<typeof OutputSchema>;
type FilterEcho = z.infer<typeof FilterEchoSchema>;

function priorityLabel(p?: number): string {
  switch (p) {
    case 1:
      return 'min';
    case 2:
      return 'low';
    case 4:
      return 'high';
    case 5:
      return 'max';
    default:
      return 'default';
  }
}

function filterSummary(f: FilterEcho | undefined): string {
  if (!f) return 'none';
  const parts: string[] = [];
  if (f.id) parts.push(`id=${literal(f.id)}`);
  if (f.title) parts.push(`title=${literal(f.title)}`);
  if (f.message) parts.push(`message=${literal(f.message)}`);
  if (f.priority?.length) parts.push(`priority=[${f.priority.join(',')}]`);
  if (f.tags?.length) parts.push(`tags=[${f.tags.map(literal).join(',')}]`);
  return parts.length ? parts.join(', ') : 'none';
}

export const ntfyFetchMessages = tool(TOOL_NAME, {
  description: `Poll cached messages from one or more ntfy topics with optional filters. Returns a snapshot of cached messages — use it to confirm delivery, replay missed alerts, or audit topic activity — and with \`wait_seconds\` waits up to ${WAIT_CAP_SECONDS} s for the first matching message when none is cached yet. Multiple topics are passed as a comma-separated list. One call returns the newest messages of the window; when more match, page through the whole window oldest-first by passing \`nextCursor\` back as \`cursor\`. Long bodies are truncated client-side to keep list responses bounded; refetch with that message \`id\` to read one in full.`,
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: InputSchema,
  output: OutputSchema,

  // Agent-facing success-path context — the resolved topic/since, the returned
  // count, the truncation flags, the active filters, and empty/truncated guidance.
  // Merged into structuredContent and mirrored into a content[] trailer.
  enrichment: {
    topic: z
      .string()
      .describe(
        'Echo of the resolved topic (or comma-separated list) — useful when `NTFY_DEFAULT_TOPIC` filled in for an omitted `topic`.',
      ),
    since: z
      .string()
      .describe(
        'Echo of the `since` value sent to ntfy — the input trimmed, or the default `10m` when it was omitted or blank. On a cursor page under a duration, the Unix time where the walk began, which the cursor carries.',
      ),
    count: z.number().describe('Number of messages returned in this response.'),
    totalCount: z
      .number()
      .describe(
        'Messages in the fetched window, before `limit` and `cursor` apply. On a cursor page under a duration `since`, the window runs from where the walk began, so it counts arrivals since then and drops expired messages. When `upstreamTruncated` is set it counts only what ntfy returned.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when this response holds fewer messages than `totalCount`. Without `cursor`, the newest `limit` are returned and the older head is left out; on a cursor page, the other pages hold the rest. `nextCursor` says whether more follow.',
      ),
    nextCursor: z
      .string()
      .optional()
      .describe(
        "Pass verbatim as `cursor`, with the same `topic`, `since`, and filters, to get the next page oldest-first. Without `cursor` it names the oldest message of the window, starting a walk through the whole window; on a cursor page, the message after this page. Under a duration `since` it is `<message id>@<unix seconds>`, the seconds marking where the walk began, which keeps the walk's window from shrinking as ntfy's clock advances. Absent on the last page, on an empty result, and when nothing was left out.",
      ),
    upstreamTruncated: z
      .boolean()
      .optional()
      .describe(
        'True when ntfy itself capped the replay at its per-topic size limit and dropped the oldest messages in the window before responding. Those messages are not reachable through this server, and every count reported covers only what ntfy returned. Absent when ntfy sent the whole window.',
      ),
    appliedFilters: FilterEchoSchema.optional().describe(
      'Active filter inputs the server applied; absent when no filters were set.',
    ),
    waitedSeconds: z
      .number()
      .optional()
      .describe(
        'Seconds the call waited after the poll matched nothing; 0 when the wait could not start. Absent when no wait ran.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when the result is empty or truncated, here or by ntfy, when the call waited, or when ntfy may not read `since` as meant: a number below 1000000000 as Unix seconds, 12 digits as a message ID, a negative duration as a time from now. Echoes the criteria and suggests how to broaden, paginate, or keep waiting.',
      ),
  },

  enrichmentTrailer: {
    appliedFilters: { render: (f) => `**Filters:** ${filterSummary(f)}` },
  },

  errors: [
    {
      reason: 'forbidden_topic',
      code: JsonRpcErrorCode.Forbidden,
      when: 'ntfy refused access to the topic with its own 401 or 403 error: the topic needs credentials this server did not send, or the ones it sent lack access.',
      recovery:
        'Try an unprotected topic instead; if this topic must stay protected, ask the operator to configure ntfy auth (`NTFY_AUTH_TOKEN`, or `NTFY_AUTH_USERNAME` + `NTFY_AUTH_PASSWORD`, or per-host entries in `NTFY_SERVERS`) before retrying.',
    },
    {
      reason: 'invalid_since',
      code: JsonRpcErrorCode.ValidationError,
      when: "ntfy rejected `since` as `invalid since parameter` (a malformed duration or timestamp, or a duration unit other than `s`, `m`, `h`), or `since` is a whole number of 1000000000000 or more — a millisecond timestamp, which ntfy would read as seconds past any message — refused before any request. Any other 400 from ntfy keeps ntfy's own text and carries no reason",
      recovery:
        'Use one of: `all`, `latest`, a duration like `10m` / `2h` / `24h` (units `s`, `m`, `h`), a Unix timestamp (seconds), or a message ID.',
    },
    {
      reason: 'cursor_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: "`cursor` names no message in the fetched window: its message expired from ntfy's cache or fell outside ntfy's replay, or the cursor came from a call with a different `topic`, `since`, or filters.",
      recovery:
        'Call again without `cursor` to restart from the newest messages and page from the new `nextCursor`, or widen `since` (for example to `all`) if the message should still be cached.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ntfy answered 429 — on the status line, or as an error line written into the replay — and was still answering it when retries ran out.',
      retryable: true,
      recovery:
        "Wait for ntfy's rate-limit window to pass before polling again — `retryAfter` seconds when the error carries it. A request-rate limit (`too many requests`) clears within minutes; a daily quota (`daily … reached`) resets within 24 hours.",
    },
    {
      reason: 'upstream_unreachable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'A DNS, connection, or network failure or a 5xx answer that outlasted the retries, no complete answer within the call deadline, or a 5xx whose `Retry-After` is longer than the call can wait.',
      retryable: true,
      recovery:
        'When the error carries `retryAfter`, the ntfy server is answering and asked for that wait: poll again once it has passed. Otherwise verify the configured `NTFY_BASE_URL` (or per-call `base_url`) resolves and is reachable; check network connectivity, then retry.',
    },
    {
      reason: 'upstream_malformed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The poll response was not ntfy's JSON message stream (an HTML page, a cut-off or corrupted body) on every attempt.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        "The server at the base URL answered with something other than ntfy's JSON message stream. Check that `base_url` (or the configured `NTFY_BASE_URL`) points at an ntfy server, then retry.",
    },
    {
      reason: 'not_ntfy_endpoint',
      code: JsonRpcErrorCode.NotFound,
      when: "The poll did not reach an ntfy topic route: a non-2xx answer without ntfy's JSON error envelope on a status no other reason covers (such as a 404, 405, or 501, or a 401 or 403 without the envelope), or ntfy's own 40401 `page not found`. The code stays the one the HTTP status maps to",
      retryable: false,
      thrownBy: 'service',
      recovery:
        'Check that `base_url` (or the configured `NTFY_BASE_URL`) is the root URL of an ntfy server, not a page under it, and that no proxy in front of it refused the request. A `topic` of `docs`, `static`, or `file` is never polled as a topic, since ntfy serves its own documentation, web-app files, and attachments under those names: poll another topic.',
    },
  ],

  async handler(input: Input, ctx): Promise<Output> {
    // The poll and any wait after it share one deadline, measured from here.
    const callStartedAt = Date.now();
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

    /**
     * ntfy trims every query parameter, so a blank or whitespace-only value is
     * no value at all. Resolve that here, before it reaches the query, the echo,
     * or the body-cap decision: a blank `since` would otherwise widen the window
     * to ntfy's `all`, and a blank `id` would lift the cap on an unfiltered list.
     * `present()` runs on the trimmed value, the one that is sent: `trim()` alone
     * leaves U+0085, which ntfy reads as blank.
     */
    const requestedSince = present(input.since.trim()) ?? DEFAULT_SINCE;
    /**
     * How ntfy reads the caller's own `since` — a message ID first, twelve
     * digits included, then Unix seconds — never the window start a cursor
     * carries: that is a current 10-digit time, sent only under a duration.
     */
    const sinceId = MESSAGE_ID.test(requestedSince) ? requestedSince : undefined;
    const digitMessageId = sinceId !== undefined && DIGIT_MESSAGE_ID.test(sinceId);
    const sinceSeconds =
      sinceId === undefined && UNIX_SECONDS.test(requestedSince)
        ? Number(requestedSince)
        : undefined;
    if (sinceSeconds !== undefined && sinceSeconds >= SINCE_SECONDS_CEILING) {
      throw ctx.fail(
        'invalid_since',
        `since "${requestedSince}" is 1000000000000 or more: ntfy reads a numeric since as Unix seconds, which puts it so far ahead that no message can match.`,
        {
          recovery: {
            hint: 'A numeric `since` is a Unix timestamp in seconds (10 digits today): divide a millisecond timestamp by 1000, or send a duration such as `10m`.',
          },
        },
      );
    }
    const tags = input.tags?.map((t) => t.trim()).filter((t) => present(t) !== undefined);
    const filters: FilterEcho = {
      priority: input.priority?.length ? input.priority : undefined,
      tags: tags?.length ? tags : undefined,
      id: present(input.id?.trim()),
      title: present(input.title?.trim()),
      message: present(input.message?.trim()),
    };
    const rawCursor = present(input.cursor?.trim());
    const cursor = rawCursor === undefined ? undefined : parseCursor(rawCursor);
    /**
     * ntfy measures a duration from its own "now" on every call, so the window's
     * oldest messages — the first a walk asks for — are the first to fall out of
     * it. A cursor page under a duration polls from the walk's window start the
     * cursor carries instead. Every other `since` form is a fixed bound and goes
     * out as given.
     */
    const moving = isDuration(requestedSince);
    const pinned = moving ? cursor?.start : undefined;
    const since = pinned === undefined ? requestedSince : String(pinned);
    // Read off the value sent: a cursor page polls from its pinned start, not from the duration.
    const aheadOfNow = isAheadOfNow(since);
    /** The poll's query; a wait's stream reuses it whole, so both read one window. */
    const query: NtfyFetchParams = {
      topic,
      since,
      scheduled: input.scheduled,
      // Schema-validated to the 1–5 domain above.
      priority: filters.priority as Priority[] | undefined,
      tags: filters.tags,
      id: filters.id,
      title: filters.title,
      message: filters.message,
    };

    let polled: NtfyFetchResult;
    try {
      polled = await getNtfyService().fetch(query, { baseUrl: overrideBase, signal: ctx.signal });
    } catch (err) {
      // Already carries its declared reason; the unreachable branch below would
      // otherwise claim it, since it too is a retry-exhausted ServiceUnavailable.
      if (isUpstreamMalformed(err)) throw err;
      const code = getCode(err);
      const msg = getMessage(err);
      if (isAuthRejection(err)) {
        throw ctx.fail('forbidden_topic', msg || 'ntfy refused access to the topic.');
      }
      if (isRateLimitedCode(code)) {
        throw ctx.fail(
          'rate_limited',
          msg || 'ntfy returned 429 after retries.',
          rateLimitedData(err),
        );
      }
      // ntfy's 40008 is the one poll 400 about `since`; any other (a disallowed
      // topic, too many topics) keeps ntfy's own text and no `since` advice.
      if (isInvalidSinceRejection(err)) {
        throw ctx.fail('invalid_since', msg, undefined, { cause: err });
      }
      if (isUpstreamUnreachable(err)) {
        throw ctx.fail(
          'upstream_unreachable',
          msg || 'ntfy server is unreachable.',
          unreachableWaitData(err, 'poll again'),
          { cause: err },
        );
      }
      throw err;
    }

    /**
     * Keep only notification events, dropping connection-level frames, and only
     * the first message of any repeated ID. ntfy never repeats one; a window that
     * did would give a cursor two positions, and a walk could be handed the same
     * cursor forever.
     */
    const seenIds = new Set<string>();
    let repeatedIds = 0;
    let notifications = polled.messages.filter((m) => {
      if (m.event === 'open' || m.event === 'keepalive') return false;
      if (seenIds.has(m.id)) {
        repeatedIds += 1;
        return false;
      }
      seenIds.add(m.id);
      return true;
    });
    if (repeatedIds > 0) {
      ctx.log.warning('Dropped poll messages that repeat an earlier message ID', { repeatedIds });
    }
    const { upstreamTruncated } = polled;
    const { applied: limit, clamped } = clampLimit(
      input.limit,
      { cap: MAX_LIMIT, tool: TOOL_NAME },
      ctx,
    );
    const { applied: waitSeconds, clamped: waitClamped } = clampLimit(
      input.wait_seconds,
      { cap: WAIT_CAP_SECONDS, tool: TOOL_NAME, input: 'wait_seconds' },
      ctx,
    );

    /**
     * A poll that matched nothing waits for the next message when asked to and
     * when one could still match: never under `id`, since no new message carries
     * an existing ID, nor under `cursor`, whose window holds the cursor's
     * message. The wait ends inside the deadline the poll started, and skips a
     * row ntfy re-sends from before the window the poll's `since` opened.
     */
    const waited: NtfyWaitResult | undefined =
      notifications.length === 0 &&
      waitSeconds > 0 &&
      filters.id === undefined &&
      cursor === undefined
        ? await getNtfyService().waitForMessage(query, {
            baseUrl: overrideBase,
            signal: ctx.signal,
            holdMs: Math.max(
              0,
              Math.min(waitSeconds * 1000, callStartedAt + CALL_DEADLINE_MS - Date.now()),
            ),
            windowStart:
              sinceId !== undefined
                ? { kind: 'id', id: sinceId }
                : sinceSeconds !== undefined
                  ? { kind: 'time', seconds: sinceSeconds }
                  : undefined,
          })
        : undefined;
    const waitedSeconds =
      waited === undefined ? undefined : waited.outcome === 'busy' ? 0 : seconds(waited.waitedMs);
    if (waited !== undefined) {
      // Never the message itself: its envelope names the topic.
      ctx.log.info('Waited for an ntfy message', {
        outcome: waited.outcome,
        waitedSeconds,
        ...(waited.outcome === 'failed' ? { cause: waited.cause } : {}),
      });
    }
    // The message that ended a wait is the window: one row, nothing left out.
    if (waited?.outcome === 'arrived') notifications = [waited.message];
    const totalCount = notifications.length;

    /**
     * ntfy returns the window oldest-first. Without a cursor the page is the
     * newest `limit` (the tail); with one, it starts at the cursor's message.
     * Anchoring on a message ID rather than an offset keeps a walk stable while
     * new messages append and old ones expire between calls.
     */
    let start = Math.max(0, totalCount - limit);
    if (cursor !== undefined) {
      start = notifications.findIndex((m) => m.id === cursor.id);
      if (start === -1) {
        throw ctx.fail(
          'cursor_not_found',
          `Cursor "${rawCursor}" names none of the ${totalCount} messages in the fetched window (since "${since}"${pinned === undefined ? '' : ', where the walk began'}).`,
        );
      }
    }
    const page = notifications.slice(start, start + limit);
    // The first message not yet given, walking the window oldest-first: the
    // window's head after an uncursored call, the message after a cursor page.
    const nextId =
      cursor === undefined
        ? start > 0
          ? notifications[0]?.id
          : undefined
        : notifications[start + limit]?.id;
    // Under a duration, every cursor of a walk carries the same window start:
    // the one it was handed, or else this window's oldest message time.
    const nextCursor =
      nextId === undefined
        ? undefined
        : formatCursor(
            nextId,
            moving
              ? (pinned ?? notifications.reduce((t, m) => Math.min(t, m.time), Infinity))
              : undefined,
          );
    const truncated = page.length < totalCount;

    ctx.log.info('Fetched ntfy messages', {
      requested: input.limit,
      returned: page.length,
      totalCount,
      paged: cursor !== undefined,
      truncated,
      upstreamTruncated,
    });

    ctx.enrich({ topic, since, count: page.length, totalCount, truncated });
    if (nextCursor !== undefined) ctx.enrich({ nextCursor });
    if (upstreamTruncated) ctx.enrich({ upstreamTruncated });

    const hasFilters = Object.values(filters).some((v) => v !== undefined);
    if (hasFilters) ctx.enrich({ appliedFilters: filters });
    if (waitedSeconds !== undefined) ctx.enrich({ waitedSeconds });

    // `notice` is last-wins, so every condition contributes a sentence here and
    // the joined text is set once.
    const notices: string[] = [];
    // How ntfy read a numeric or negative `since` leads, since it explains the window the rest describes.
    if (digitMessageId) {
      notices.push(
        `ntfy reads the 12-digit \`since\` ${literal(requestedSince)} as a message ID, not a Unix timestamp; an ID it does not hold returns the whole cache.`,
      );
    } else if (sinceSeconds !== undefined && sinceSeconds < SINCE_SECONDS_FLOOR) {
      // Out of a `Date`'s range only far below zero: a large positive value was refused above.
      notices.push(
        `ntfy reads \`since\` ${literal(requestedSince)} as Unix seconds, ${unixInstant(sinceSeconds) ?? 'a time before 1970'}, not as a duration; for a duration, add a unit, such as \`10m\`.`,
      );
    } else if (aheadOfNow) {
      const ahead = since.slice(1);
      notices.push(
        `ntfy reads \`since\` ${literal(since)} as ${ahead} from now, so the window holds no message published before this call, only delayed ones due after that time, which need \`scheduled: true\`; for the last ${ahead}, use ${literal(ahead)}.`,
      );
    }
    // Under ntfy's replay cap the count is of what ntfy sent, not of every match.
    const found = upstreamTruncated
      ? `ntfy returned ${totalCount} messages`
      : `${totalCount} messages matched`;
    if (page.length === 0) {
      notices.push(
        `No messages on topic ${literal(topic)} (since ${literal(since)})${
          hasFilters ? ` with filters ${filterSummary(filters)}` : ''
        }.`,
      );
      // No published message enters a window ahead of now, so neither the advice nor a retry
      // below would find one; the sentence that leads the notice says what would.
      if (!aheadOfNow) {
        // `all` is already the widest window, so there is nothing wider to suggest.
        notices.push(
          since === 'all'
            ? `That window is everything ntfy still caches, so ${hasFilters ? 'drop filters or ' : ''}verify the topic name.`
            : `Try a wider \`since\` window${hasFilters ? ', drop filters,' : ''} or verify the topic name.`,
        );
        if (!input.scheduled) {
          notices.push(
            'A delayed message ntfy has not delivered yet is returned only with `scheduled: true`.',
          );
        }
      }
      if (waited?.outcome === 'timedOut') {
        // A wait that ran its course covered the seconds a just-published message can take to show.
        notices.push(
          `None arrived during the ${waitedSeconds}-second wait; call again with the same arguments to keep waiting.`,
        );
      } else if (!aheadOfNow) {
        notices.push(
          'A message published in the last few seconds may not be returned yet, so retry shortly before concluding it is missing.',
        );
      }
    } else if (nextCursor !== undefined) {
      const continuation = `call again with \`cursor\` set to ${literal(nextCursor)} and the same \`topic\`, \`since\`, and filters`;
      // A pinned page's window starts where the walk began, which a fresh call
      // under the same duration no longer reaches, so dropping `cursor` is no shortcut.
      const raise =
        input.limit < MAX_LIMIT && totalCount < MAX_LIMIT && pinned === undefined
          ? ` Or raise \`limit\` to ${totalCount}${cursor === undefined ? '' : ' and drop `cursor`'} to get the whole window in one call.`
          : '';
      const served = clamped
        ? `one call returns at most ${MAX_LIMIT} (\`limit\` ${input.limit} was served as ${MAX_LIMIT})`
        : undefined;
      if (cursor === undefined) {
        const cut = served ?? `\`limit\` was ${input.limit}`;
        notices.push(
          `${found} (\`totalCount\`) but ${cut}, so this response holds the newest ${page.length} and leaves out the older ${start}. To read the whole window oldest-first, ${continuation}, then pass each response's \`nextCursor\` as the next \`cursor\`.${raise}`,
        );
      } else {
        const of = upstreamTruncated ? 'messages ntfy returned' : 'messages in the window';
        notices.push(
          `This page holds ${page.length} of the ${totalCount} ${of} (\`totalCount\`), oldest-first from \`cursor\`${served ? `; ${served}` : ''}. For the next page, ${continuation}.${raise}`,
        );
      }
    } else if (truncated) {
      notices.push(
        `Last page: ${page.length === 1 ? 'this message ends' : `these ${page.length} messages end`} the window (\`totalCount\` ${totalCount}); the earlier pages hold the rest.`,
      );
    }
    if (waited === undefined) {
      if (waitSeconds > 0 && filters.id !== undefined && page.length === 0) {
        notices.push(
          '`wait_seconds` is ignored when `id` is set: no new message carries an existing ID.',
        );
      }
    } else {
      // A timed-out wait already spoke, among the empty-result sentences above.
      if (waited.outcome === 'arrived') {
        notices.push(
          `Arrived after ${waitedSeconds} s of waiting. To wait for the next message, call again with \`since\` set to this message's \`id\`; a row that shares its \`time\` may have been published before it.`,
        );
      } else if (waited.outcome === 'failed') {
        notices.push(
          `${waited.waitedMs === 0 ? 'The wait could not start' : `The wait ended after ${waitedSeconds} s`}: ${literal(waited.cause)}.`,
        );
        // Under a window ahead of now only a wait returns a published message; a poll never does.
        if (!aheadOfNow) notices.push('Poll again later instead of waiting.');
      } else if (waited.outcome === 'busy') {
        notices.push(
          `This server already has ${MAX_OPEN_WAITS} waits open, the most it runs at once, so this call returned without waiting.`,
        );
      }
      if (waitClamped && waited.outcome !== 'busy') {
        notices.push(
          `\`wait_seconds\` ${input.wait_seconds} was served as ${WAIT_CAP_SECONDS}, the most one call waits.`,
        );
      }
    }
    if (upstreamTruncated) {
      notices.push(
        `ntfy capped this replay at its per-topic size limit and dropped the oldest messages in the window before responding; they are not reachable through this server${
          truncated
            ? ''
            : `, and ${page.length === 1 ? 'this message is' : `these ${page.length} messages are`} what ntfy returned`
        }.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    // A call pinned to one message by `id` returns its body whole — the only
    // path to a body the list cap (~500 UTF-16 code units) would otherwise cut.
    // A blank `id` was resolved to no filter above, so that response is still a
    // capped list.
    const truncateBody = filters.id === undefined;
    // Only a `scheduled` poll can return a row ntfy still holds. ntfy schedules
    // by its own clock, so its `Date` decides — or, for the row that ended a
    // wait, the stream's `open` line; this server's clock stands in only when
    // that header is missing or unparseable.
    const scheduledAsOfSeconds = input.scheduled
      ? waited?.outcome === 'arrived'
        ? waited.ntfyClockSeconds
        : (polled.ntfyClockSeconds ?? Date.now() / 1000)
      : undefined;
    return {
      messages: page.map((m) => shapeMessage(m, { truncateBody, scheduledAsOfSeconds })),
    };
  },

  format(result) {
    if (result.messages.length === 0) {
      return [{ type: 'text', text: 'No messages matched the query.' }];
    }

    const blocks = result.messages.map((m) => {
      const lines: string[] = [
        `### ${literal(m.id)} — ${literal(m.event)} on ${literal(m.topic)}`,
        // A queued row's `time` is its future delivery time, not when it was sent.
        m.scheduled ? `Delivers: ${m.time} (scheduled)` : `Time: ${m.time}`,
      ];
      if (m.expires) lines.push(`Cache expires: ${m.expires}`);
      if (m.sequence_id) lines.push(`Sequence ID: ${literal(m.sequence_id)}`);
      if (m.title) lines.push(`Title: ${literal(m.title)}`);
      if (m.priority !== undefined) {
        lines.push(`Priority: ${m.priority} (${priorityLabel(m.priority)})`);
      }
      if (m.tags?.length) lines.push(`Tags: ${m.tags.map(literal).join(' · ')}`);
      if (m.click) lines.push(`Click action: ${literal(m.click)}`);
      // A code span, never an image: the publisher picks the URL, and an image
      // would have a rendering client fetch it.
      if (m.icon) lines.push(`Icon: ${literal(m.icon)}`);
      if (m.attachment) {
        const a = m.attachment;
        const meta: string[] = [];
        if (a.type) meta.push(`type: ${literal(a.type)}`);
        if (a.size !== undefined) meta.push(`size: ${a.size} bytes`);
        if (a.expires !== undefined) meta.push(`expires: ${a.expires}`);
        const suffix = meta.length ? ` (${meta.join(', ')})` : '';
        lines.push(`Attachment: ${literal(a.name)} — ${literal(a.url)}${suffix}`);
      }
      if (m.actions?.length) {
        lines.push('Actions:');
        for (const a of m.actions) lines.push(`- ${literal(JSON.stringify(a))}`);
      }
      if (m.encoding) lines.push(`Body encoding: ${literal(m.encoding)}`);
      if (m.message !== undefined) {
        lines.push('', literalBlock(m.message, m.markdown ? 'markdown' : 'text'));
        if (m.messageTruncated !== undefined) {
          lines.push(`_(${m.messageTruncated} more UTF-16 code units)_`);
        }
      }
      return lines.join('\n');
    });

    return [{ type: 'text', text: blocks.join('\n\n') }];
  },
});
