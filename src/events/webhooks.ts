import type { Database } from 'bun:sqlite';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import * as Trails from '@ontrails/core';

import type {
  DispatchLifecycleEvent,
  DispatchLifecycleEventKind,
} from '../daemon/worker-daemon.js';

export const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 5;
export const DEFAULT_WEBHOOK_BASE_BACKOFF_MS = 1000;
export const DEFAULT_WEBHOOK_MAX_BACKOFF_MS = 60_000;
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5000;
export const DEFAULT_SIGNATURE_TOLERANCE_SEC = 300;

export const NORMALIZED_WEBHOOK_EVENT_KINDS: ReadonlySet<DispatchLifecycleEventKind> =
  new Set([
    'session.started',
    'session.working',
    'session.turn_stopped',
    'session.blocked',
    'session.replied',
    'session.exited',
  ]);

export type WebhookEnvelope = Readonly<{
  blockId: string | null;
  completionSeq: number | null;
  conversationId: string | null;
  correlationId: string | null;
  detail: Readonly<Record<string, unknown>>;
  eventId: string;
  kind: DispatchLifecycleEventKind;
  occurredAt: string;
  provider: string | null;
  schemaVersion: 1;
  hostId: string;
}>;

export type WebhookTargetConfig = Readonly<{
  allowPrivateNetwork?: boolean;
  secret: string;
  url: string;
}>;

export type WebhookDeliveryStatus = 'delivered' | 'failed_terminal' | 'pending';

export type WebhookDeliveryRecord = Readonly<{
  attempts: number;
  correlationId: string | null;
  createdAt: string;
  deliveredAt: string | null;
  eventId: string;
  kind: string;
  lastError: string | null;
  lastHttpStatus: number | null;
  maxAttempts: number;
  nextAttemptAt: string;
  status: WebhookDeliveryStatus;
  targetUrl: string;
  webhookId: string;
}>;

interface DeliveryDbRow {
  attempts: number;
  correlation_id: string | null;
  created_at: string;
  delivered_at: string | null;
  event_id: string;
  kind: string;
  last_error: string | null;
  last_http_status: number | null;
  max_attempts: number;
  next_attempt_at: string;
  payload_json: string;
  status: WebhookDeliveryStatus;
  target_url: string;
  webhook_id: string;
}

export const migrateWebhookDeliveries = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      webhook_id TEXT NOT NULL,
      target_url TEXT NOT NULL,
      event_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      correlation_id TEXT,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'delivered', 'failed_terminal')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      max_attempts INTEGER NOT NULL CHECK(max_attempts > 0),
      next_attempt_at TEXT NOT NULL,
      last_http_status INTEGER,
      last_error TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      PRIMARY KEY(webhook_id, target_url)
    ) STRICT
  `);
  database.run(`
    CREATE INDEX IF NOT EXISTS webhook_deliveries_due
      ON webhook_deliveries(status, next_attempt_at)
  `);
};

const isLoopbackHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]'
  );
};

const isBlockedIpv4 = (host: string, allowPrivateNetwork: boolean): boolean => {
  const parts = host.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  // Always block 0.0.0.0/8 and link-local / cloud metadata 169.254.0.0/16.
  if (a === 0 || (a === 169 && b === 254)) {
    return true;
  }
  if (a === 127) {
    return false;
  }
  if (allowPrivateNetwork) {
    return false;
  }
  // Block RFC1918 and CGNAT when private network is not explicitly allowed.
  if (a === 10) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  return false;
};

/** Canonical compressed IPv6 text, with any embedded dotted IPv4 rewritten to hex. */
const canonicalIpv6 = (address: string): string => {
  const [bare = ''] = address.split('%');
  try {
    return new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  } catch {
    return bare;
  }
};

/**
 * Returns the IPv4 address carried by an IPv4-mapped (`::ffff:0:0/96`),
 * NAT64 (`64:ff9b::/96`), IPv4-compatible (`::/96`), or 6to4 (`2002::/16`)
 * IPv6 address.
 */
const embeddedIpv4 = (canonical: string): string | null => {
  const match =
    /^(?:::ffff:|64:ff9b::|::)(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/.exec(
      canonical
    ) ??
    // A group left out by `::` is zero.
    /^2002:(?:([0-9a-f]{1,4})(?::([0-9a-f]{1,4}))?)?(?::|$)/.exec(canonical);
  if (match === null) {
    return null;
  }
  const high = Number.parseInt(match[1] ?? '0', 16);
  const low = Number.parseInt(match[2] ?? '0', 16);
  return [
    Math.floor(high / 256),
    high % 256,
    Math.floor(low / 256),
    low % 256,
  ].join('.');
};

const isBlockedIpv6 = (host: string, allowPrivateNetwork: boolean): boolean => {
  const stripped = canonicalIpv6(host.replaceAll(/^\[|\]$/g, '').toLowerCase());
  if (stripped === '::1') {
    return false;
  }
  if (
    stripped === '::' ||
    stripped.startsWith('fe8') ||
    stripped.startsWith('fe9') ||
    stripped.startsWith('fea') ||
    stripped.startsWith('feb')
  ) {
    return true;
  }
  if (
    !allowPrivateNetwork &&
    (stripped.startsWith('fc') || stripped.startsWith('fd'))
  ) {
    return true;
  }
  const ipv4 = embeddedIpv4(stripped);
  if (ipv4 !== null) {
    // Loopback has its own spellings; an embedded one is never a valid target.
    return ipv4.startsWith('127.') || isBlockedIpv4(ipv4, allowPrivateNetwork);
  }
  return false;
};

/**
 * Validates a webhook target URL for HTTPS and SSRF safety.
 * Loopback targets may use `http:` or `https:` (for local bridges or `rex forward`);
 * non-loopback targets must use `https:` and cannot target link-local, metadata,
 * or private network addresses unless explicitly opted in.
 */
export const validateWebhookTargetUrl = (
  rawUrl: string,
  options: Readonly<{ allowPrivateNetwork?: boolean }> = {}
): Trails.Result<URL, Trails.ValidationError> => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return Trails.Result.err(
      new Trails.ValidationError(`Invalid webhook target URL: "${rawUrl}"`)
    );
  }
  if (parsed.username || parsed.password) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Webhook target URL must not embed credentials'
      )
    );
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (loopback) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return Trails.Result.err(
        new Trails.ValidationError(
          'Loopback webhook URL must use http or https'
        )
      );
    }
    return Trails.Result.ok(parsed);
  }
  if (parsed.protocol !== 'https:') {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Non-loopback webhook target URL must use https://'
      )
    );
  }
  const lowerHost = parsed.hostname.toLowerCase();
  if (
    lowerHost === 'metadata.google.internal' ||
    lowerHost.endsWith('.internal') ||
    lowerHost.endsWith('.local')
  ) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Webhook target host "${parsed.hostname}" is disallowed by SSRF guard`
      )
    );
  }
  const bareHost = parsed.hostname.replaceAll(/^\[|\]$/g, '');
  const ipKind = isIP(bareHost);
  const allowPrivate = options.allowPrivateNetwork === true;
  if (ipKind === 4 && isBlockedIpv4(bareHost, allowPrivate)) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Webhook IPv4 target "${bareHost}" is disallowed by SSRF guard`
      )
    );
  }
  if (ipKind === 6 && isBlockedIpv6(bareHost, allowPrivate)) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Webhook IPv6 target "${bareHost}" is disallowed by SSRF guard`
      )
    );
  }
  return Trails.Result.ok(parsed);
};

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
export const MIN_WEBHOOK_SECRET_BYTES = 16;

/**
 * Validates and decodes a Standard Webhooks signing secret (`whsec_<base64>`
 * or raw UTF-8 secret), requiring at least 16 decoded bytes (128 bits) so
 * malformed `whsec_` values can never silently yield an empty HMAC key.
 */
export const validateWebhookSecret = (
  secret: string
): Trails.Result<Buffer, Trails.ValidationError> => {
  const trimmed = secret.trim();
  if (trimmed.length === 0) {
    return Trails.Result.err(
      new Trails.ValidationError('Webhook signing secret must not be empty')
    );
  }
  if (trimmed.startsWith('whsec_')) {
    const rawB64 = trimmed.slice('whsec_'.length);
    if (
      rawB64.length === 0 ||
      rawB64.length % 4 !== 0 ||
      !BASE64_PATTERN.test(rawB64)
    ) {
      return Trails.Result.err(
        new Trails.ValidationError(
          'Malformed whsec_ webhook signing secret: expected valid base64'
        )
      );
    }
    const decoded = Buffer.from(rawB64, 'base64');
    if (decoded.byteLength < MIN_WEBHOOK_SECRET_BYTES) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Decoded whsec_ webhook secret must be at least ${MIN_WEBHOOK_SECRET_BYTES} bytes`
        )
      );
    }
    return Trails.Result.ok(decoded);
  }
  const rawBytes = Buffer.from(trimmed, 'utf-8');
  if (rawBytes.byteLength < MIN_WEBHOOK_SECRET_BYTES) {
    return Trails.Result.err(
      new Trails.ValidationError(
        `Webhook signing secret must be at least ${MIN_WEBHOOK_SECRET_BYTES} bytes`
      )
    );
  }
  return Trails.Result.ok(rawBytes);
};

export const stableWebhookId = (eventId: string, hostId?: string): string => {
  const canonical =
    hostId === undefined ? eventId : JSON.stringify([hostId, eventId]);
  const hash = createHash('sha256').update(canonical, 'utf-8').digest('hex');
  return `msg_${hash.slice(0, 24)}`;
};

export const signStandardWebhook = (input: {
  payload: string;
  secret: string;
  timestampSec: number;
  webhookId: string;
}): string => {
  const key = validateWebhookSecret(input.secret);
  if (key.isErr()) {
    throw key.error;
  }
  const signedContent = `${input.webhookId}.${input.timestampSec}.${input.payload}`;
  const digest = createHmac('sha256', key.value)
    .update(signedContent, 'utf-8')
    .digest('base64');
  return `v1,${digest}`;
};

export const verifyStandardWebhookSignature = (input: {
  nowSec?: number;
  payload: string;
  secret: string;
  signatureHeader: string | null;
  timestampHeader: string | null;
  toleranceSec?: number;
  webhookIdHeader: string | null;
}): boolean => {
  if (
    !input.webhookIdHeader ||
    !input.timestampHeader ||
    !input.signatureHeader
  ) {
    return false;
  }
  const keyResult = validateWebhookSecret(input.secret);
  if (keyResult.isErr()) {
    return false;
  }
  const timestampSec = Number.parseInt(input.timestampHeader, 10);
  if (!Number.isSafeInteger(timestampSec) || timestampSec <= 0) {
    return false;
  }
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const tolerance = input.toleranceSec ?? DEFAULT_SIGNATURE_TOLERANCE_SEC;
  if (Math.abs(nowSec - timestampSec) > tolerance) {
    return false;
  }
  const signedContent = `${input.webhookIdHeader}.${timestampSec}.${input.payload}`;
  const expected = `v1,${createHmac('sha256', keyResult.value)
    .update(signedContent, 'utf-8')
    .digest('base64')}`;
  const expectedBuf = Buffer.from(expected, 'utf-8');
  // Standard Webhooks allows space-separated signatures for key rotation.
  const candidates = input.signatureHeader.trim().split(/\s+/);
  for (const candidate of candidates) {
    const candidateBuf = Buffer.from(candidate, 'utf-8');
    if (
      candidateBuf.byteLength === expectedBuf.byteLength &&
      timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return true;
    }
  }
  return false;
};

export const buildWebhookEnvelope = (
  event: DispatchLifecycleEvent
): WebhookEnvelope => ({
  blockId: event.blockId,
  completionSeq: event.completionSeq,
  conversationId: event.conversationId,
  correlationId: event.correlationId,
  detail: event.detail,
  eventId: event.eventId,
  hostId: event.hostId,
  kind: event.kind,
  occurredAt: event.occurredAt,
  provider: event.provider,
  schemaVersion: 1,
});

const toDeliveryRecord = (row: DeliveryDbRow): WebhookDeliveryRecord => ({
  attempts: row.attempts,
  correlationId: row.correlation_id,
  createdAt: row.created_at,
  deliveredAt: row.delivered_at,
  eventId: row.event_id,
  kind: row.kind,
  lastError: row.last_error,
  lastHttpStatus: row.last_http_status,
  maxAttempts: row.max_attempts,
  nextAttemptAt: row.next_attempt_at,
  status: row.status,
  targetUrl: row.target_url,
  webhookId: row.webhook_id,
});

export type WebhookFetchFn = (
  url: string,
  init: RequestInit
) => Promise<Response>;

export type WebhookDnsLookupFn = (
  hostname: string
) => Promise<readonly Readonly<{ address: string; family: number }>[]>;

export type LifecycleWebhookEmitterOptions = Readonly<{
  baseBackoffMs?: number;
  clock?: () => Date;
  database: Database;
  fetchFn?: WebhookFetchFn;
  lookupFn?: WebhookDnsLookupFn;
  maxAttempts?: number;
  maxBackoffMs?: number;
  targets: readonly WebhookTargetConfig[];
  timeoutMs?: number;
}>;

export interface LifecycleWebhookEmitter {
  enqueue(event: DispatchLifecycleEvent): number;
  flushDue(): Promise<{
    delivered: number;
    failedTerminal: number;
    retried: number;
  }>;
  listDeliveries(limit?: number): readonly WebhookDeliveryRecord[];
}

const isBlockedResolvedAddress = (
  address: string,
  family: number,
  allowPrivateNetwork: boolean
): boolean => {
  const bare = address.replaceAll(/^\[|\]$/g, '').toLowerCase();
  if (family === 4 || isIP(bare) === 4) {
    // A public DNS name must never resolve to loopback (127.0.0.0/8) or blocked ranges.
    const firstOctet = Number.parseInt(bare.split('.')[0] ?? '', 10);
    if (firstOctet === 127) {
      return true;
    }
    return isBlockedIpv4(bare, allowPrivateNetwork);
  }
  if (canonicalIpv6(bare) === '::1') {
    return true;
  }
  return isBlockedIpv6(bare, allowPrivateNetwork);
};

/** A disallowed address is final; a name that does not resolve may resolve later. */
const verifyResolvedTargetDns = async (
  targetUrl: string,
  allowPrivateNetwork: boolean,
  lookupFn: WebhookDnsLookupFn
): Promise<
  Trails.Result<void, Trails.NetworkError | Trails.ValidationError>
> => {
  const parsed = new URL(targetUrl);
  const bareHost = parsed.hostname.replaceAll(/^\[|\]$/g, '');
  if (isLoopbackHostname(parsed.hostname) || isIP(bareHost) !== 0) {
    return Trails.Result.ok();
  }
  let records: readonly Readonly<{ address: string; family: number }>[];
  try {
    records = await lookupFn(bareHost);
  } catch (error) {
    return Trails.Result.err(
      new Trails.NetworkError(
        `DNS resolution failed for webhook host "${bareHost}": ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
  if (records.length === 0) {
    return Trails.Result.err(
      new Trails.NetworkError(
        `Webhook host "${bareHost}" resolved to no IP addresses`
      )
    );
  }
  for (const record of records) {
    if (
      isBlockedResolvedAddress(
        record.address,
        record.family,
        allowPrivateNetwork
      )
    ) {
      return Trails.Result.err(
        new Trails.ValidationError(
          `Webhook host "${bareHost}" resolved to disallowed address "${record.address}"`
        )
      );
    }
  }
  return Trails.Result.ok();
};

/**
 * Durable Standard Webhooks emitter with stable `webhook-id` deduplication,
 * bounded exponential backoff on 5xx/network/DNS lookup errors, immediate terminal stop on
 * 4xx/410, and SSRF/HTTPS target validation.
 */
export const createLifecycleWebhookEmitter = (
  options: LifecycleWebhookEmitterOptions
): Trails.Result<LifecycleWebhookEmitter, Trails.ValidationError> => {
  const validatedTargets = new Map<string, WebhookTargetConfig>();
  for (const target of options.targets) {
    const validSecret = validateWebhookSecret(target.secret);
    if (validSecret.isErr()) {
      return validSecret;
    }
    const valid = validateWebhookTargetUrl(target.url, {
      allowPrivateNetwork: target.allowPrivateNetwork,
    });
    if (valid.isErr()) {
      return valid;
    }
    validatedTargets.set(valid.value.toString(), {
      ...target,
      url: valid.value.toString(),
    });
  }

  migrateWebhookDeliveries(options.database);
  const clock = options.clock ?? (() => new Date());
  const fetchFn: WebhookFetchFn =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const lookupFn: WebhookDnsLookupFn =
    options.lookupFn ??
    (async (hostname) => await dnsLookup(hostname, { all: true }));
  const maxAttempts = Math.max(
    1,
    options.maxAttempts ?? DEFAULT_WEBHOOK_MAX_ATTEMPTS
  );
  const baseBackoffMs = Math.max(
    10,
    options.baseBackoffMs ?? DEFAULT_WEBHOOK_BASE_BACKOFF_MS
  );
  const maxBackoffMs = Math.max(
    baseBackoffMs,
    options.maxBackoffMs ?? DEFAULT_WEBHOOK_MAX_BACKOFF_MS
  );
  const timeoutMs = Math.max(
    100,
    options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS
  );

  const enqueue = (event: DispatchLifecycleEvent): number => {
    if (!NORMALIZED_WEBHOOK_EVENT_KINDS.has(event.kind)) {
      return 0;
    }
    const webhookId = stableWebhookId(event.eventId, event.hostId);
    const payloadJson = JSON.stringify(buildWebhookEnvelope(event));
    const nowIso = clock().toISOString();
    let inserted = 0;
    for (const target of validatedTargets.values()) {
      const changes = options.database.run(
        `INSERT INTO webhook_deliveries(
           webhook_id, target_url, event_id, kind, correlation_id,
           payload_json, status, attempts, max_attempts, next_attempt_at,
           created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
         ON CONFLICT(webhook_id, target_url) DO NOTHING`,
        [
          webhookId,
          target.url,
          event.eventId,
          event.kind,
          event.correlationId,
          payloadJson,
          maxAttempts,
          nowIso,
          nowIso,
        ]
      );
      inserted += changes.changes;
    }
    return inserted;
  };

  const deliverOne = async (
    row: DeliveryDbRow,
    target: WebhookTargetConfig
  ): Promise<'delivered' | 'failed_terminal' | 'retried'> => {
    const now = clock();
    const nowIso = now.toISOString();
    const timestampSec = Math.floor(now.getTime() / 1000);
    const nextAttempts = row.attempts + 1;
    const signature = signStandardWebhook({
      payload: row.payload_json,
      secret: target.secret,
      timestampSec,
      webhookId: row.webhook_id,
    });

    const dnsCheck = await verifyResolvedTargetDns(
      target.url,
      target.allowPrivateNetwork === true,
      lookupFn
    );
    if (dnsCheck.isErr() && dnsCheck.error instanceof Trails.ValidationError) {
      options.database.run(
        `UPDATE webhook_deliveries
         SET status = 'failed_terminal', attempts = ?, last_http_status = NULL,
             last_error = ?
         WHERE webhook_id = ? AND target_url = ?`,
        [nextAttempts, dnsCheck.error.message, row.webhook_id, row.target_url]
      );
      return 'failed_terminal';
    }

    let httpStatus: number | null = null;
    let errorMessage: string | null = null;
    try {
      if (dnsCheck.isErr()) {
        throw dnsCheck.error;
      }
      const response = await fetchFn(target.url, {
        body: row.payload_json,
        headers: {
          'content-type': 'application/json',
          'webhook-id': row.webhook_id,
          'webhook-signature': signature,
          'webhook-timestamp': String(timestampSec),
        },
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      httpStatus = response.status;
      if (response.status >= 200 && response.status < 300) {
        options.database.run(
          `UPDATE webhook_deliveries
           SET status = 'delivered', attempts = ?, last_http_status = ?,
               last_error = NULL, delivered_at = ?
           WHERE webhook_id = ? AND target_url = ?`,
          [nextAttempts, httpStatus, nowIso, row.webhook_id, row.target_url]
        );
        return 'delivered';
      }
      errorMessage = `HTTP ${response.status}`;
      // Never retry 4xx (including 410 Gone).
      if (response.status >= 400 && response.status < 500) {
        options.database.run(
          `UPDATE webhook_deliveries
           SET status = 'failed_terminal', attempts = ?, last_http_status = ?,
               last_error = ?
           WHERE webhook_id = ? AND target_url = ?`,
          [
            nextAttempts,
            httpStatus,
            errorMessage,
            row.webhook_id,
            row.target_url,
          ]
        );
        return 'failed_terminal';
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    if (nextAttempts >= row.max_attempts) {
      options.database.run(
        `UPDATE webhook_deliveries
         SET status = 'failed_terminal', attempts = ?, last_http_status = ?,
             last_error = ?
         WHERE webhook_id = ? AND target_url = ?`,
        [nextAttempts, httpStatus, errorMessage, row.webhook_id, row.target_url]
      );
      return 'failed_terminal';
    }

    const backoffMs = Math.min(
      maxBackoffMs,
      baseBackoffMs * 2 ** (nextAttempts - 1)
    );
    const nextAttemptIso = new Date(now.getTime() + backoffMs).toISOString();
    options.database.run(
      `UPDATE webhook_deliveries
       SET attempts = ?, last_http_status = ?, last_error = ?,
           next_attempt_at = ?
       WHERE webhook_id = ? AND target_url = ?`,
      [
        nextAttempts,
        httpStatus,
        errorMessage,
        nextAttemptIso,
        row.webhook_id,
        row.target_url,
      ]
    );
    return 'retried';
  };

  const flushDue = async (): Promise<{
    delivered: number;
    failedTerminal: number;
    retried: number;
  }> => {
    const activeUrls = [...validatedTargets.keys()];
    if (activeUrls.length === 0) {
      return { delivered: 0, failedTerminal: 0, retried: 0 };
    }
    const nowIso = clock().toISOString();
    const placeholders = activeUrls.map(() => '?').join(', ');
    const due = options.database
      .query<DeliveryDbRow, (number | string)[]>(
        `SELECT * FROM webhook_deliveries
         WHERE status = 'pending'
           AND next_attempt_at <= ?
           AND target_url IN (${placeholders})
         ORDER BY next_attempt_at ASC, created_at ASC
         LIMIT 50`
      )
      .all(nowIso, ...activeUrls);

    let delivered = 0;
    let failedTerminal = 0;
    let retried = 0;
    for (const row of due) {
      const target = validatedTargets.get(row.target_url);
      if (target === undefined) {
        continue;
      }
      const outcome = await deliverOne(row, target);
      if (outcome === 'delivered') {
        delivered += 1;
      } else if (outcome === 'failed_terminal') {
        failedTerminal += 1;
      } else {
        retried += 1;
      }
    }
    return { delivered, failedTerminal, retried };
  };

  const listDeliveries = (limit = 100): readonly WebhookDeliveryRecord[] =>
    options.database
      .query<DeliveryDbRow, [number]>(
        `SELECT * FROM webhook_deliveries
         ORDER BY created_at DESC, webhook_id DESC
         LIMIT ?`
      )
      .all(Math.max(1, Math.min(500, limit)))
      .map(toDeliveryRecord);

  return Trails.Result.ok({ enqueue, flushDue, listDeliveries });
};
