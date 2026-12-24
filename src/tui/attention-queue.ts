import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';

import type { IdentityStore } from '../store/identity/store.js';
import type { InboxStore } from '../store/inbox/store.js';
import type { DashboardAgentProvider } from './dashboard-state.js';

export type AttentionItemKind = 'approval' | 'completion' | 'question';

export type AttentionItemStatus =
  | 'pending'
  | 'resolved'
  | 'resolving'
  | 'skipped';

export type AttentionResolutionType =
  | 'answered'
  | 'approved'
  | 'completion_confirmed'
  | 'skipped';

export type AttentionChoice = Readonly<{
  label: string;
  value: string;
}>;

export type AttentionChoiceInput = AttentionChoice | string;

export type AttentionDigestInput = Readonly<{
  choices?: readonly AttentionChoiceInput[];
  context?: string;
  kind: AttentionItemKind;
  summary: string;
  targetGeneration?: number | null;
}>;

export type AttentionQueueItem = Readonly<{
  agentId: string;
  agentLabel: string;
  blockId: string | null;
  choices: readonly AttentionChoice[];
  contentDigest: string;
  context: string;
  createdAt: string;
  id: string;
  impact: number;
  kind: AttentionItemKind;
  provider: DashboardAgentProvider;
  requiresDigestPin: boolean;
  resolvedAt: string | null;
  sourceMessageId: string | null;
  hostId: string | null;
  status: AttentionItemStatus;
  summary: string;
  targetGeneration: number | null;
  updatedAt: string;
}>;

export type AttentionResolutionAction =
  | Readonly<{ type: 'approve' }>
  | Readonly<{ choiceIndex: number; type: 'answer' }>
  | Readonly<{ type: 'confirm' }>
  | Readonly<{ type: 'skip' }>;

export type AttentionQueueResolution = Readonly<{
  action: AttentionResolutionAction['type'];
  actorId: string | null;
  agentId: string;
  choiceIndex: number | null;
  choiceValue: string | null;
  deliveredMessageId: string | null;
  deliveryIdempotencyKey: string | null;
  id: number;
  itemId: string;
  itemKind: AttentionItemKind;
  pinnedDigest: string;
  resolutionType: AttentionResolutionType;
  resolvedAt: string;
  targetGeneration: number | null;
}>;

export type EnqueueAttentionItemInput = Readonly<{
  agentId: string;
  agentLabel: string;
  blockId?: string | null;
  choices?: readonly AttentionChoiceInput[];
  context?: string;
  createdAt?: string;
  id?: string;
  impact?: number;
  kind: AttentionItemKind;
  provider?: DashboardAgentProvider;
  requiresDigestPin?: boolean;
  sourceMessageId?: string | null;
  hostId?: string | null;
  summary: string;
  targetGeneration?: number | null;
}>;

export type UpdateAttentionItemInput = Readonly<{
  blockId?: string | null;
  choices?: readonly AttentionChoiceInput[];
  context?: string;
  impact?: number;
  itemId: string;
  requiresDigestPin?: boolean;
  summary?: string;
  targetGeneration?: number | null;
}>;

export type ResolveAttentionItemInput = Readonly<{
  action: AttentionResolutionAction;
  actorId?: string;
  expectedDigest?: string;
  itemId: string;
}>;

export type AttentionDeliveryPayload = Readonly<{
  action: Exclude<AttentionResolutionAction['type'], 'skip'>;
  agentId: string;
  body: string;
  choiceIndex: number | null;
  choiceValue: string | null;
  contentDigest: string;
  idempotencyKey: string;
  item: AttentionQueueItem;
  resolutionType: Exclude<AttentionResolutionType, 'skipped'>;
  hostId: string | null;
  targetGeneration: number | null;
}>;

export type AttentionDeliveryResult =
  | Readonly<{ messageId?: string | null; ok: true }>
  | Readonly<{ error: string; ok: false }>;

export type AttentionDeliveryCallback = (
  payload: AttentionDeliveryPayload
) => AttentionDeliveryResult;

export type ResolveAttentionOutcome =
  | Readonly<{
      delivered: boolean;
      deliveryIdempotencyKey: string | null;
      deliveryMessageId: string | null;
      item: AttentionQueueItem;
      ok: true;
      resolution: AttentionQueueResolution;
    }>
  | Readonly<{
      currentDigest: string;
      expectedDigest: string | null;
      item: AttentionQueueItem;
      message: string;
      ok: false;
      reason: 'stale_digest';
    }>
  | Readonly<{
      actualGeneration: number | null;
      expectedGeneration: number | null;
      item: AttentionQueueItem;
      message: string;
      ok: false;
      reason: 'generation_mismatch';
    }>
  | Readonly<{
      item: AttentionQueueItem | null;
      message: string;
      ok: false;
      reason:
        | 'already_resolved'
        | 'delivery_failed'
        | 'invalid_action'
        | 'invalid_choice'
        | 'not_found';
    }>;

export type AttentionQueueStoreOptions = Readonly<{
  clock?: () => string;
  deliver?: AttentionDeliveryCallback;
  getCurrentGeneration?: (agentId: string) => number | null | undefined;
  idGenerator?: () => string;
  inboxStore?: InboxStore;
  operatorActorId?: string;
}>;

interface AttentionItemRow {
  agent_id: string;
  agent_label: string;
  block_id: string | null;
  choices_json: string;
  content_digest: string;
  context: string;
  created_at: string;
  id: string;
  impact: number;
  kind: AttentionItemKind;
  provider: DashboardAgentProvider;
  requires_digest_pin: number;
  resolved_at: string | null;
  source_message_id: string | null;
  host_id: string | null;
  status: AttentionItemStatus;
  summary: string;
  target_generation: number | null;
  updated_at: string;
}

interface AttentionResolutionRow {
  action: AttentionResolutionAction['type'];
  actor_id: string | null;
  agent_id: string;
  choice_index: number | null;
  choice_value: string | null;
  delivered_message_id: string | null;
  delivery_idempotency_key: string | null;
  id: number;
  item_id: string;
  item_kind: AttentionItemKind;
  pinned_digest: string;
  resolution_type: AttentionResolutionType;
  resolved_at: string;
  target_generation: number | null;
}

const ATTENTION_KIND_PRIORITY: Readonly<Record<AttentionItemKind, number>> = {
  approval: 0,
  completion: 2,
  question: 1,
};

const isIdentityStore = (
  source: Database | IdentityStore
): source is IdentityStore =>
  typeof (source as IdentityStore).databaseConnection === 'function';

/** Normalizes string or structured choice entries into a deterministic list. */
export const normalizeAttentionChoices = (
  choices?: readonly AttentionChoiceInput[]
): AttentionChoice[] => {
  if (choices === undefined || choices.length === 0) {
    return [];
  }
  return choices.map((choice) =>
    typeof choice === 'string'
      ? { label: choice, value: choice }
      : { label: choice.label, value: choice.value }
  );
};

/**
 * Computes a deterministic SHA-256 hex digest pinning an attention item's
 * previewed content, choices, and target worker binding generation.
 */
export const computeAttentionDigest = (input: AttentionDigestInput): string => {
  const normalizedChoices = normalizeAttentionChoices(input.choices);
  const canonical = JSON.stringify({
    choices: normalizedChoices.map((choice) => ({
      label: choice.label,
      value: choice.value,
    })),
    context: input.context ?? '',
    kind: input.kind,
    summary: input.summary,
    targetGeneration: input.targetGeneration ?? null,
  });
  return createHash('sha256').update(canonical, 'utf-8').digest('hex');
};

/** Builds the deterministic one-time delivery idempotency key for an item + generation. */
export const buildAttentionDeliveryKey = (
  itemId: string,
  targetGeneration: number | null
): string => {
  const genPart =
    targetGeneration === null ? 'none' : String(Math.trunc(targetGeneration));
  return `attention-resolve:${itemId}:gen:${genPart}`;
};

/**
 * Sorts attention items by urgency/impact:
 * approval -> question -> completion, then higher impact weight, then oldest createdAt.
 */
export const compareAttentionItems = (
  left: AttentionQueueItem,
  right: AttentionQueueItem
): number => {
  const kindDiff =
    ATTENTION_KIND_PRIORITY[left.kind] - ATTENTION_KIND_PRIORITY[right.kind];
  if (kindDiff !== 0) {
    return kindDiff;
  }
  const impactDiff = right.impact - left.impact;
  if (impactDiff !== 0) {
    return impactDiff;
  }
  const createdDiff = left.createdAt.localeCompare(right.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return left.id.localeCompare(right.id);
};

export const sortAttentionItems = (
  items: readonly AttentionQueueItem[]
): AttentionQueueItem[] => [...items].toSorted(compareAttentionItems);

interface PendingResolutionIntent {
  action: AttentionResolutionAction['type'];
  actorId: string | null;
  choiceIndex: number | null;
  choiceValue: string | null;
  deliveryKey: string;
  resolutionType: Exclude<AttentionResolutionType, 'skipped'>;
}

const parsePendingIntent = (
  raw: string | null
): PendingResolutionIntent | null => {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.action !== 'string' ||
      typeof record.deliveryKey !== 'string' ||
      typeof record.resolutionType !== 'string'
    ) {
      return null;
    }
    return {
      action: record.action as AttentionResolutionAction['type'],
      actorId: typeof record.actorId === 'string' ? record.actorId : null,
      choiceIndex:
        typeof record.choiceIndex === 'number' ? record.choiceIndex : null,
      choiceValue:
        typeof record.choiceValue === 'string' ? record.choiceValue : null,
      deliveryKey: record.deliveryKey,
      resolutionType: record.resolutionType as Exclude<
        AttentionResolutionType,
        'skipped'
      >,
    };
  } catch {
    return null;
  }
};

const OPERATOR_PROFILE_KEY = 'dispatch-operator';

const deterministicOperatorUuid = (hostId: string): string => {
  const hex = createHash('sha256')
    .update(`dispatch-operator:${hostId}`, 'utf-8')
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/**
 * Ensures a dedicated host-local operator identity (`dispatch-operator`)
 * exists in the IdentityStore so human TUI decisions are never attributed to
 * the receiving worker.
 */
export const ensureHostOperatorActor = (
  identityStore: IdentityStore,
  hostId: string
): string | null => {
  const registered = identityStore.registerConversation({
    hostId,
    nativeConversationId: deterministicOperatorUuid(hostId),
    profileKey: OPERATOR_PROFILE_KEY,
    provider: 'codex',
  });
  if (registered.isErr()) {
    return null;
  }
  identityStore.assignAlias({
    alias: OPERATOR_PROFILE_KEY,
    conversationId: registered.value.conversation.id,
  });
  return registered.value.conversation.id;
};

const MAX_ATTENTION_IMPACT = 100;

/** Impact is chosen by the sender, so it is kept to whole numbers from 0 to 100. */
const normalizeImpact = (impact: number): number =>
  Number.isNaN(impact)
    ? 0
    : Math.trunc(Math.min(MAX_ATTENTION_IMPACT, Math.max(0, impact)));

/** Ensures the Attention Queue tables exist without modifying `schema_migrations`. */
export const ensureAttentionQueueSchema = (database: Database): void => {
  database.run(`
    CREATE TABLE IF NOT EXISTS attention_queue_items (
      id TEXT PRIMARY KEY,
      host_id TEXT,
      agent_id TEXT NOT NULL,
      agent_label TEXT NOT NULL,
      provider TEXT NOT NULL CHECK(provider IN ('antigravity', 'claude', 'codex', 'unknown')),
      block_id TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('approval', 'question', 'completion')),
      impact INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '',
      choices_json TEXT NOT NULL DEFAULT '[]',
      requires_digest_pin INTEGER NOT NULL DEFAULT 0 CHECK(requires_digest_pin IN (0, 1)),
      target_generation INTEGER CHECK(target_generation IS NULL OR target_generation > 0),
      source_message_id TEXT,
      content_digest TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'resolving', 'resolved', 'skipped')),
      pending_intent_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT
    ) STRICT
  `);

  const columns = database
    .query<{ name: string }, []>('PRAGMA table_info(attention_queue_items)')
    .all();
  if (!columns.some((col) => col.name === 'pending_intent_json')) {
    database.run(
      'ALTER TABLE attention_queue_items ADD COLUMN pending_intent_json TEXT'
    );
  }

  database.run(`
    CREATE INDEX IF NOT EXISTS attention_queue_items_pending_idx
    ON attention_queue_items(status, kind, impact DESC, created_at ASC, id ASC)
  `);

  database.run(`
    CREATE TABLE IF NOT EXISTS attention_queue_resolutions (
      id INTEGER PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES attention_queue_items(id),
      agent_id TEXT NOT NULL,
      item_kind TEXT NOT NULL CHECK(item_kind IN ('approval', 'question', 'completion')),
      action TEXT NOT NULL CHECK(action IN ('approve', 'answer', 'confirm', 'skip')),
      resolution_type TEXT NOT NULL CHECK(
        resolution_type IN ('approved', 'answered', 'completion_confirmed', 'skipped')
      ),
      choice_index INTEGER CHECK(choice_index IS NULL OR choice_index > 0),
      choice_value TEXT,
      pinned_digest TEXT NOT NULL,
      target_generation INTEGER CHECK(target_generation IS NULL OR target_generation > 0),
      delivery_idempotency_key TEXT UNIQUE,
      delivered_message_id TEXT,
      actor_id TEXT,
      resolved_at TEXT NOT NULL
    ) STRICT
  `);

  database.run(`
    CREATE UNIQUE INDEX IF NOT EXISTS attention_queue_resolutions_once_idx
    ON attention_queue_resolutions(item_id) WHERE resolution_type <> 'skipped'
  `);

  database.run(`
    CREATE INDEX IF NOT EXISTS attention_queue_resolutions_agent_idx
    ON attention_queue_resolutions(agent_id, resolved_at DESC, id DESC)
  `);
};

const parseChoicesJson = (raw: string): AttentionChoice[] => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const choices: AttentionChoice[] = [];
    for (const entry of parsed) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        'label' in entry &&
        'value' in entry &&
        typeof entry.label === 'string' &&
        typeof entry.value === 'string'
      ) {
        choices.push({ label: entry.label, value: entry.value });
      }
    }
    return choices;
  } catch {
    return [];
  }
};

const itemFromRow = (row: AttentionItemRow): AttentionQueueItem => ({
  agentId: row.agent_id,
  agentLabel: row.agent_label,
  blockId: row.block_id,
  choices: parseChoicesJson(row.choices_json),
  contentDigest: row.content_digest,
  context: row.context,
  createdAt: row.created_at,
  hostId: row.host_id,
  id: row.id,
  impact: row.impact,
  kind: row.kind,
  provider: row.provider,
  requiresDigestPin: row.requires_digest_pin === 1,
  resolvedAt: row.resolved_at,
  sourceMessageId: row.source_message_id,
  status: row.status,
  summary: row.summary,
  targetGeneration: row.target_generation,
  updatedAt: row.updated_at,
});

const resolutionFromRow = (
  row: AttentionResolutionRow
): AttentionQueueResolution => ({
  action: row.action,
  actorId: row.actor_id,
  agentId: row.agent_id,
  choiceIndex: row.choice_index,
  choiceValue: row.choice_value,
  deliveredMessageId: row.delivered_message_id,
  deliveryIdempotencyKey: row.delivery_idempotency_key,
  id: row.id,
  itemId: row.item_id,
  itemKind: row.item_kind,
  pinnedDigest: row.pinned_digest,
  resolutionType: row.resolution_type,
  resolvedAt: row.resolved_at,
  targetGeneration: row.target_generation,
});

const validateActionForItem = (
  item: AttentionQueueItem,
  action: AttentionResolutionAction
):
  | Readonly<{
      choiceIndex: number | null;
      choiceValue: string | null;
      ok: true;
      resolutionType: AttentionResolutionType;
    }>
  | Readonly<{
      message: string;
      ok: false;
      reason: 'invalid_action' | 'invalid_choice';
    }> => {
  if (action.type === 'skip') {
    return {
      choiceIndex: null,
      choiceValue: null,
      ok: true,
      resolutionType: 'skipped',
    };
  }
  if (action.type === 'approve') {
    if (item.kind !== 'approval') {
      return {
        message: 'Approve (a) only applies to approval items',
        ok: false,
        reason: 'invalid_action',
      };
    }
    return {
      choiceIndex: null,
      choiceValue: null,
      ok: true,
      resolutionType: 'approved',
    };
  }
  if (action.type === 'confirm') {
    if (item.kind !== 'completion') {
      return {
        message: 'Confirm (c) only applies to agent-proposed completions',
        ok: false,
        reason: 'invalid_action',
      };
    }
    return {
      choiceIndex: null,
      choiceValue: null,
      ok: true,
      resolutionType: 'completion_confirmed',
    };
  }
  if (item.kind !== 'question') {
    return {
      message: 'Numeric choice (1-9) only applies to question items',
      ok: false,
      reason: 'invalid_action',
    };
  }
  const { choiceIndex } = action;
  const chosen =
    Number.isInteger(choiceIndex) && choiceIndex >= 1
      ? item.choices[choiceIndex - 1]
      : undefined;
  if (chosen === undefined) {
    const rangeHint =
      item.choices.length > 0
        ? ` (valid 1-${String(item.choices.length)})`
        : ' (no choices available)';
    return {
      message: `Choice ${String(choiceIndex)} is out of range${rangeHint}`,
      ok: false,
      reason: 'invalid_choice',
    };
  }
  return {
    choiceIndex,
    choiceValue: chosen.value,
    ok: true,
    resolutionType: 'answered',
  };
};

const checkDigestPin = (
  item: AttentionQueueItem,
  expectedDigest: string | undefined
): ResolveAttentionOutcome | null => {
  const requiresPin = item.kind === 'approval' || item.requiresDigestPin;
  if (requiresPin && expectedDigest === undefined) {
    return {
      currentDigest: item.contentDigest,
      expectedDigest: null,
      item,
      message: `Digest pin required for ${item.kind} item ${item.id} (current ${item.contentDigest.slice(0, 12)})`,
      ok: false,
      reason: 'stale_digest',
    };
  }
  if (expectedDigest !== undefined && expectedDigest !== item.contentDigest) {
    return {
      currentDigest: item.contentDigest,
      expectedDigest,
      item,
      message: `Scope changed before confirmation (expected ${expectedDigest.slice(0, 12)}, current ${item.contentDigest.slice(0, 12)})`,
      ok: false,
      reason: 'stale_digest',
    };
  }
  return null;
};

const formatDeliveryBody = (
  item: AttentionQueueItem,
  resolutionType: Exclude<AttentionResolutionType, 'skipped'>,
  choiceIndex: number | null,
  choiceValue: string | null
): string => {
  const shortDigest = item.contentDigest.slice(0, 12);
  const genLabel =
    item.targetGeneration === null ? 'none' : String(item.targetGeneration);
  if (resolutionType === 'answered') {
    return `[attention:answered] item=${item.id} choice=${String(choiceIndex ?? 0)} (${choiceValue ?? ''}) digest=${shortDigest} gen=${genLabel}`;
  }
  if (resolutionType === 'completion_confirmed') {
    return `[attention:completion_confirmed] item=${item.id} digest=${shortDigest} gen=${genLabel}: ${item.summary}`;
  }
  return `[attention:approved] item=${item.id} digest=${shortDigest} gen=${genLabel}: ${item.summary}`;
};

const ITEM_SELECT = `
  SELECT id, host_id, agent_id, agent_label, provider, block_id, kind,
    impact, summary, context, choices_json, requires_digest_pin,
    target_generation, source_message_id, content_digest, status,
    created_at, updated_at, resolved_at
  FROM attention_queue_items
`;

const RESOLUTION_SELECT = `
  SELECT id, item_id, agent_id, item_kind, action, resolution_type,
    choice_index, choice_value, pinned_digest, target_generation,
    delivery_idempotency_key, delivered_message_id, actor_id, resolved_at
  FROM attention_queue_resolutions
`;

export class AttentionQueueStore {
  private readonly clock: () => string;
  private readonly database: Database;
  private readonly deliverCallback: AttentionDeliveryCallback | null;
  private readonly getCurrentGenerationOverride:
    | ((agentId: string) => number | null | undefined)
    | null;
  private readonly idGenerator: () => string;
  private readonly identityStore: IdentityStore | null;
  private readonly inboxStore: InboxStore | null;
  private readonly operatorActorId: string | null;

  constructor(
    source: Database | IdentityStore,
    options: AttentionQueueStoreOptions = {}
  ) {
    if (isIdentityStore(source)) {
      this.identityStore = source;
      this.database = source.databaseConnection();
    } else {
      this.identityStore = null;
      this.database = source;
    }
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.deliverCallback = options.deliver ?? null;
    this.getCurrentGenerationOverride = options.getCurrentGeneration ?? null;
    this.idGenerator =
      options.idGenerator ?? (() => `att_${randomUUID().slice(0, 12)}`);
    this.inboxStore = options.inboxStore ?? null;
    this.operatorActorId = options.operatorActorId ?? null;
    ensureAttentionQueueSchema(this.database);
    this.reconcileInterrupted();
  }

  /** Repeating an explicit `id` returns the item that is already stored. */
  enqueue(input: EnqueueAttentionItemInput): AttentionQueueItem {
    const id = input.id ?? this.idGenerator();
    const now = input.createdAt ?? this.clock();
    const choices = normalizeAttentionChoices(input.choices);
    const context = input.context ?? '';
    const impact = normalizeImpact(input.impact ?? 0);
    const provider = input.provider ?? 'unknown';
    const requiresDigestPin =
      input.requiresDigestPin ?? input.kind === 'approval';
    const targetGeneration = this.resolveInitialGeneration(
      input.agentId,
      input.targetGeneration
    );
    const contentDigest = computeAttentionDigest({
      choices,
      context,
      kind: input.kind,
      summary: input.summary,
      targetGeneration,
    });

    const { changes } = this.database
      .query(
        `INSERT INTO attention_queue_items (
          id, host_id, agent_id, agent_label, provider, block_id, kind,
          impact, summary, context, choices_json, requires_digest_pin,
          target_generation, source_message_id, content_digest, status,
          created_at, updated_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)
        ON CONFLICT(id) DO NOTHING`
      )
      .run(
        id,
        input.hostId ?? null,
        input.agentId,
        input.agentLabel,
        provider,
        input.blockId ?? null,
        input.kind,
        impact,
        input.summary,
        context,
        JSON.stringify(choices),
        requiresDigestPin ? 1 : 0,
        targetGeneration,
        input.sourceMessageId ?? null,
        contentDigest,
        now,
        now
      );
    if (changes === 0) {
      const existing = input.id === undefined ? null : this.getItem(id);
      if (existing === null) {
        throw new Error(`Attention item ${id} could not be stored`);
      }
      return existing;
    }

    return {
      agentId: input.agentId,
      agentLabel: input.agentLabel,
      blockId: input.blockId ?? null,
      choices,
      contentDigest,
      context,
      createdAt: now,
      hostId: input.hostId ?? null,
      id,
      impact,
      kind: input.kind,
      provider,
      requiresDigestPin,
      resolvedAt: null,
      sourceMessageId: input.sourceMessageId ?? null,
      status: 'pending',
      summary: input.summary,
      targetGeneration,
      updatedAt: now,
    };
  }

  update(input: UpdateAttentionItemInput): AttentionQueueItem | null {
    return this.database
      .transaction(() => {
        const existing = this.getItem(input.itemId);
        if (existing === null || existing.status !== 'pending') {
          return null;
        }
        const summary = input.summary ?? existing.summary;
        const context = input.context ?? existing.context;
        const choices =
          input.choices === undefined
            ? [...existing.choices]
            : normalizeAttentionChoices(input.choices);
        const impact =
          input.impact === undefined
            ? existing.impact
            : normalizeImpact(input.impact);
        const blockId =
          input.blockId === undefined ? existing.blockId : input.blockId;
        const requiresDigestPin =
          input.requiresDigestPin ?? existing.requiresDigestPin;
        const targetGeneration =
          input.targetGeneration === undefined
            ? existing.targetGeneration
            : input.targetGeneration;
        const updatedAt = this.clock();
        const contentDigest = computeAttentionDigest({
          choices,
          context,
          kind: existing.kind,
          summary,
          targetGeneration,
        });

        this.database
          .query(
            `UPDATE attention_queue_items
             SET summary = ?, context = ?, choices_json = ?, impact = ?,
                 block_id = ?, requires_digest_pin = ?, target_generation = ?,
                 content_digest = ?, updated_at = ?
             WHERE id = ? AND status = 'pending'`
          )
          .run(
            summary,
            context,
            JSON.stringify(choices),
            impact,
            blockId,
            requiresDigestPin ? 1 : 0,
            targetGeneration,
            contentDigest,
            updatedAt,
            input.itemId
          );

        return {
          ...existing,
          blockId,
          choices,
          contentDigest,
          context,
          impact,
          requiresDigestPin,
          summary,
          targetGeneration,
          updatedAt,
        };
      })
      .immediate();
  }

  getItem(itemId: string): AttentionQueueItem | null {
    const row = this.database
      .query<AttentionItemRow, [string]>(`${ITEM_SELECT} WHERE id = ?`)
      .get(itemId);
    return row === null ? null : itemFromRow(row);
  }

  listPending(): AttentionQueueItem[] {
    this.reconcileInterrupted();
    const rows = this.database
      .query<AttentionItemRow, []>(
        `${ITEM_SELECT} WHERE status = 'pending' ORDER BY created_at ASC, id ASC`
      )
      .all();
    return sortAttentionItems(rows.map(itemFromRow));
  }

  /**
   * Reconciles any rows left in `resolving` after an unexpected process exit:
   * - If an inbox message or resolution row already exists for the persisted
   *   delivery key, finalizes the item as `resolved` without duplicating delivery.
   * - Otherwise restores the item to `pending` so the operator can retry safely.
   */
  reconcileInterrupted(): number {
    return this.database
      .transaction(() => {
        const stuckRows = this.database
          .query<AttentionItemRow & { pending_intent_json: string | null }, []>(
            `SELECT id, host_id, agent_id, agent_label, provider, block_id, kind,
              impact, summary, context, choices_json, requires_digest_pin,
              target_generation, source_message_id, content_digest, status,
              pending_intent_json, created_at, updated_at, resolved_at
            FROM attention_queue_items
            WHERE status = 'resolving'`
          )
          .all();
        if (stuckRows.length === 0) {
          return 0;
        }
        const inboxTableExists =
          this.database
            .query<{ present: number }, []>(
              "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'inbox_messages'"
            )
            .get() !== null;
        const now = this.clock();
        for (const row of stuckRows) {
          this.reconcileSingleInterruptedRow(row, inboxTableExists, now);
        }
        return stuckRows.length;
      })
      .immediate();
  }

  private reconcileSingleInterruptedRow(
    row: AttentionItemRow & { pending_intent_json: string | null },
    inboxTableExists: boolean,
    now: string
  ): void {
    const item = itemFromRow(row);
    const intent = parsePendingIntent(row.pending_intent_json);
    const deliveryKey =
      intent?.deliveryKey ??
      buildAttentionDeliveryKey(item.id, item.targetGeneration);
    const existingResolution = this.database
      .query<{ resolved_at: string }, [string, string]>(
        `SELECT resolved_at FROM attention_queue_resolutions
         WHERE item_id = ? OR delivery_idempotency_key = ?
         ORDER BY id DESC LIMIT 1`
      )
      .get(item.id, deliveryKey);
    if (existingResolution !== null) {
      this.database
        .query(
          `UPDATE attention_queue_items
           SET status = 'resolved', resolved_at = ?, updated_at = ?, pending_intent_json = NULL
           WHERE id = ? AND status = 'resolving'`
        )
        .run(existingResolution.resolved_at, now, item.id);
      return;
    }
    const deliveredMessage = inboxTableExists
      ? this.database
          .query<{ created_at: string; id: string }, [string]>(
            'SELECT id, created_at FROM inbox_messages WHERE idempotency_key = ? LIMIT 1'
          )
          .get(deliveryKey)
      : null;
    if (deliveredMessage !== null && intent !== null) {
      this.database
        .query(
          `UPDATE attention_queue_items
           SET status = 'resolved', resolved_at = ?, updated_at = ?, pending_intent_json = NULL
           WHERE id = ? AND status = 'resolving'`
        )
        .run(deliveredMessage.created_at, now, item.id);
      this.database
        .query(
          `INSERT INTO attention_queue_resolutions (
            item_id, agent_id, item_kind, action, resolution_type,
            choice_index, choice_value, pinned_digest, target_generation,
            delivery_idempotency_key, delivered_message_id, actor_id, resolved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          item.id,
          item.agentId,
          item.kind,
          intent.action,
          intent.resolutionType,
          intent.choiceIndex,
          intent.choiceValue,
          item.contentDigest,
          item.targetGeneration,
          deliveryKey,
          deliveredMessage.id,
          intent.actorId,
          deliveredMessage.created_at
        );
      return;
    }
    this.database
      .query(
        `UPDATE attention_queue_items
         SET status = 'pending', updated_at = ?, pending_intent_json = NULL
         WHERE id = ? AND status = 'resolving'`
      )
      .run(now, item.id);
  }

  listResolutions(itemId?: string): AttentionQueueResolution[] {
    if (itemId !== undefined) {
      const rows = this.database
        .query<AttentionResolutionRow, [string]>(
          `${RESOLUTION_SELECT} WHERE item_id = ? ORDER BY id ASC`
        )
        .all(itemId);
      return rows.map(resolutionFromRow);
    }
    const rows = this.database
      .query<AttentionResolutionRow, []>(`${RESOLUTION_SELECT} ORDER BY id ASC`)
      .all();
    return rows.map(resolutionFromRow);
  }

  latestResolutionByAgent(): Map<string, AttentionQueueResolution> {
    const rows = this.database
      .query<AttentionResolutionRow, []>(
        `${RESOLUTION_SELECT} WHERE resolution_type <> 'skipped' ORDER BY resolved_at ASC, id ASC`
      )
      .all();
    const latest = new Map<string, AttentionQueueResolution>();
    for (const row of rows) {
      latest.set(row.agent_id, resolutionFromRow(row));
    }
    return latest;
  }

  resolve(input: ResolveAttentionItemInput): ResolveAttentionOutcome {
    // When using SQLite delivery (no external callback), perform validation,
    // generation verification, inbox admission, and resolution finalization
    // inside ONE atomic SQLite write transaction so no rebind can interleave
    // and no crash can leave an item stuck in `resolving`.
    if (this.deliverCallback === null) {
      return this.resolveAtomicallyInSqlite(input);
    }

    const precheck = this.validateAndClaim(input);
    if (!precheck.ok) {
      return precheck.outcome;
    }

    const { choiceIndex, choiceValue, item, resolutionType } = precheck;
    const actorId = input.actorId ?? this.operatorActorId;

    if (resolutionType === 'skipped') {
      return this.finalizeResolution({
        action: input.action.type,
        actorId,
        choiceIndex: null,
        choiceValue: null,
        delivered: false,
        deliveredMessageId: null,
        deliveryIdempotencyKey: null,
        item,
        resolutionType: 'skipped',
        targetStatus: 'skipped',
      });
    }

    const deliveryKey = buildAttentionDeliveryKey(
      item.id,
      item.targetGeneration
    );
    const delivery = this.deliverExternalDecision({
      action: input.action.type as Exclude<
        AttentionResolutionAction['type'],
        'skip'
      >,
      choiceIndex,
      choiceValue,
      idempotencyKey: deliveryKey,
      item,
      resolutionType,
    });

    if (!delivery.ok) {
      this.releaseClaim(item.id);
      return {
        item: this.getItem(item.id) ?? item,
        message: delivery.error,
        ok: false,
        reason: 'delivery_failed',
      };
    }

    return this.finalizeResolution({
      action: input.action.type,
      actorId,
      choiceIndex,
      choiceValue,
      delivered: delivery.delivered,
      deliveredMessageId: delivery.messageId,
      deliveryIdempotencyKey: delivery.delivered ? deliveryKey : null,
      item,
      resolutionType,
      targetStatus: 'resolved',
    });
  }

  private validatePendingResolution(input: ResolveAttentionItemInput):
    | Readonly<{
        choiceIndex: number | null;
        choiceValue: string | null;
        item: AttentionQueueItem;
        ok: true;
        resolutionType: AttentionResolutionType;
      }>
    | Readonly<{ ok: false; outcome: ResolveAttentionOutcome }> {
    const item = this.getItem(input.itemId);
    if (item === null) {
      return {
        ok: false,
        outcome: {
          item: null,
          message: `Attention item ${input.itemId} not found`,
          ok: false,
          reason: 'not_found',
        },
      };
    }
    if (item.status !== 'pending') {
      return {
        ok: false,
        outcome: {
          item,
          message: `Attention item ${item.id} is already ${item.status}`,
          ok: false,
          reason: 'already_resolved',
        },
      };
    }
    const actionCheck = validateActionForItem(item, input.action);
    if (!actionCheck.ok) {
      return {
        ok: false,
        outcome: {
          item,
          message: actionCheck.message,
          ok: false,
          reason: actionCheck.reason,
        },
      };
    }
    if (actionCheck.resolutionType !== 'skipped') {
      const digestFailure = checkDigestPin(item, input.expectedDigest);
      if (digestFailure !== null) {
        return { ok: false, outcome: digestFailure };
      }
      const generationFailure = this.checkGeneration(item);
      if (generationFailure !== null) {
        return { ok: false, outcome: generationFailure };
      }
      const deliveryKey = buildAttentionDeliveryKey(
        item.id,
        item.targetGeneration
      );
      const alreadyDelivered = this.database
        .query<{ present: number }, [string]>(
          'SELECT 1 AS present FROM attention_queue_resolutions WHERE delivery_idempotency_key = ?'
        )
        .get(deliveryKey);
      if (alreadyDelivered !== null) {
        return {
          ok: false,
          outcome: {
            item,
            message: `Decision for ${item.id} was already delivered`,
            ok: false,
            reason: 'already_resolved',
          },
        };
      }
    }
    return {
      choiceIndex: actionCheck.choiceIndex,
      choiceValue: actionCheck.choiceValue,
      item,
      ok: true,
      resolutionType: actionCheck.resolutionType,
    };
  }

  private resolveAtomicallyInSqlite(
    input: ResolveAttentionItemInput
  ): ResolveAttentionOutcome {
    return this.database
      .transaction(() => {
        const validated = this.validatePendingResolution(input);
        if (!validated.ok) {
          return validated.outcome;
        }
        const { choiceIndex, choiceValue, item, resolutionType } = validated;
        const actorId = input.actorId ?? this.operatorActorId;

        if (resolutionType === 'skipped') {
          return this.writeFinalResolutionInTransaction({
            action: input.action.type,
            actorId,
            choiceIndex: null,
            choiceValue: null,
            delivered: false,
            deliveredMessageId: null,
            deliveryIdempotencyKey: null,
            item,
            resolutionType: 'skipped',
            targetStatus: 'skipped',
          });
        }

        const deliveryKey = buildAttentionDeliveryKey(
          item.id,
          item.targetGeneration
        );
        const inboxOutcome = this.admitDecisionInTransaction({
          actorId,
          choiceIndex,
          choiceValue,
          deliveryKey,
          item,
          resolutionType,
        });
        if (!inboxOutcome.ok) {
          return inboxOutcome.outcome;
        }

        return this.writeFinalResolutionInTransaction({
          action: input.action.type,
          actorId,
          choiceIndex,
          choiceValue,
          delivered: inboxOutcome.delivered,
          deliveredMessageId: inboxOutcome.messageId,
          deliveryIdempotencyKey: inboxOutcome.delivered ? deliveryKey : null,
          item,
          resolutionType,
          targetStatus: 'resolved',
        });
      })
      .immediate();
  }

  private admitDecisionInTransaction(input: {
    actorId: string | null;
    choiceIndex: number | null;
    choiceValue: string | null;
    deliveryKey: string;
    item: AttentionQueueItem;
    resolutionType: Exclude<AttentionResolutionType, 'skipped'>;
  }):
    | Readonly<{ delivered: boolean; messageId: string | null; ok: true }>
    | Readonly<{ ok: false; outcome: ResolveAttentionOutcome }> {
    if (this.inboxStore === null) {
      return { delivered: false, messageId: null, ok: true };
    }
    const hostId = this.resolveHostId(input.item);
    if (hostId === null) {
      return {
        ok: false,
        outcome: {
          item: input.item,
          message: `Cannot deliver decision for ${input.item.agentLabel}: host ID unavailable`,
          ok: false,
          reason: 'delivery_failed',
        },
      };
    }
    if (input.actorId === null || input.actorId.trim().length === 0) {
      return {
        ok: false,
        outcome: {
          item: input.item,
          message: `Cannot deliver decision for ${input.item.agentLabel}: operator actor ID is required (configure --operator-actor-id)`,
          ok: false,
          reason: 'delivery_failed',
        },
      };
    }
    const body = formatDeliveryBody(
      input.item,
      input.resolutionType,
      input.choiceIndex,
      input.choiceValue
    );
    const sent = this.inboxStore.sendInCurrentTransaction({
      activation: 'request_delivery',
      body,
      expectedRecipientBindingGeneration: input.item.targetGeneration,
      hostId,
      idempotencyKey: input.deliveryKey,
      recipientReference: input.item.agentId,
      senderActorId: input.actorId,
    });
    if (sent.isErr()) {
      if (sent.error.message.includes('generation mismatch')) {
        const live = this.lookupCurrentGeneration(input.item.agentId);
        return {
          ok: false,
          outcome: {
            actualGeneration: live.generation,
            expectedGeneration: input.item.targetGeneration,
            item: input.item,
            message: sent.error.message,
            ok: false,
            reason: 'generation_mismatch',
          },
        };
      }
      return {
        ok: false,
        outcome: {
          item: input.item,
          message: sent.error.message,
          ok: false,
          reason: 'delivery_failed',
        },
      };
    }
    return { delivered: true, messageId: sent.value.id, ok: true };
  }

  private resolveInitialGeneration(
    agentId: string,
    explicitGeneration: number | null | undefined
  ): number | null {
    if (explicitGeneration !== undefined) {
      return explicitGeneration;
    }
    const liveGen = this.lookupCurrentGeneration(agentId);
    return liveGen.checked ? liveGen.generation : null;
  }

  private lookupCurrentGeneration(
    agentId: string
  ): Readonly<{ checked: boolean; generation: number | null }> {
    if (this.getCurrentGenerationOverride !== null) {
      const value = this.getCurrentGenerationOverride(agentId);
      return { checked: true, generation: value ?? null };
    }
    if (this.identityStore === null) {
      return { checked: false, generation: null };
    }
    const binding = this.identityStore.currentBinding(agentId);
    if (binding.isErr()) {
      return { checked: true, generation: null };
    }
    if (binding.value === null || binding.value.endedAt !== null) {
      return { checked: true, generation: null };
    }
    return { checked: true, generation: binding.value.generation };
  }

  private checkGeneration(
    item: AttentionQueueItem
  ): ResolveAttentionOutcome | null {
    const live = this.lookupCurrentGeneration(item.agentId);
    if (!live.checked) {
      return null;
    }
    if (
      item.targetGeneration !== null &&
      live.generation !== item.targetGeneration
    ) {
      return {
        actualGeneration: live.generation,
        expectedGeneration: item.targetGeneration,
        item,
        message: `Worker generation changed for ${item.agentLabel} (pinned gen ${String(item.targetGeneration)}, live gen ${live.generation === null ? 'none' : String(live.generation)})`,
        ok: false,
        reason: 'generation_mismatch',
      };
    }
    if (item.targetGeneration === null && live.generation !== null) {
      return {
        actualGeneration: live.generation,
        expectedGeneration: null,
        item,
        message: `Item ${item.id} is missing pinned generation (live gen ${String(live.generation)})`,
        ok: false,
        reason: 'generation_mismatch',
      };
    }
    return null;
  }

  private validateAndClaim(input: ResolveAttentionItemInput):
    | Readonly<{
        choiceIndex: number | null;
        choiceValue: string | null;
        item: AttentionQueueItem;
        ok: true;
        resolutionType: AttentionResolutionType;
      }>
    | Readonly<{ ok: false; outcome: ResolveAttentionOutcome }> {
    return this.database
      .transaction(() => {
        const validated = this.validatePendingResolution(input);
        if (!validated.ok) {
          return validated;
        }
        const { choiceIndex, choiceValue, item, resolutionType } = validated;
        const actorId = input.actorId ?? this.operatorActorId;
        const pendingIntentJson =
          resolutionType === 'skipped'
            ? null
            : JSON.stringify({
                action: input.action.type,
                actorId,
                choiceIndex,
                choiceValue,
                deliveryKey: buildAttentionDeliveryKey(
                  item.id,
                  item.targetGeneration
                ),
                resolutionType,
              } satisfies PendingResolutionIntent);

        const now = this.clock();
        const claimed = this.database
          .query(
            `UPDATE attention_queue_items
             SET status = 'resolving', pending_intent_json = ?, updated_at = ?
             WHERE id = ? AND status = 'pending' AND content_digest = ?`
          )
          .run(pendingIntentJson, now, item.id, item.contentDigest);
        if (claimed.changes !== 1) {
          return {
            ok: false as const,
            outcome: {
              item: this.getItem(item.id),
              message: `Attention item ${item.id} changed concurrently`,
              ok: false as const,
              reason: 'already_resolved' as const,
            },
          };
        }

        return {
          choiceIndex,
          choiceValue,
          item,
          ok: true as const,
          resolutionType,
        };
      })
      .immediate();
  }

  private releaseClaim(itemId: string): void {
    const now = this.clock();
    this.database
      .query(
        `UPDATE attention_queue_items
         SET status = 'pending', pending_intent_json = NULL, updated_at = ?
         WHERE id = ? AND status = 'resolving'`
      )
      .run(now, itemId);
  }

  private deliverExternalDecision(input: {
    action: Exclude<AttentionResolutionAction['type'], 'skip'>;
    choiceIndex: number | null;
    choiceValue: string | null;
    idempotencyKey: string;
    item: AttentionQueueItem;
    resolutionType: Exclude<AttentionResolutionType, 'skipped'>;
  }):
    | Readonly<{ delivered: boolean; messageId: string | null; ok: true }>
    | Readonly<{ error: string; ok: false }> {
    if (this.deliverCallback === null) {
      return { delivered: false, messageId: null, ok: true };
    }
    const body = formatDeliveryBody(
      input.item,
      input.resolutionType,
      input.choiceIndex,
      input.choiceValue
    );

    let outcome: AttentionDeliveryResult;
    try {
      outcome = this.deliverCallback({
        action: input.action,
        agentId: input.item.agentId,
        body,
        choiceIndex: input.choiceIndex,
        choiceValue: input.choiceValue,
        contentDigest: input.item.contentDigest,
        hostId: input.item.hostId,
        idempotencyKey: input.idempotencyKey,
        item: input.item,
        resolutionType: input.resolutionType,
        targetGeneration: input.item.targetGeneration,
      });
    } catch (error) {
      return {
        error:
          error instanceof Error
            ? error.message
            : 'Attention delivery callback failed',
        ok: false,
      };
    }
    if (!outcome.ok) {
      return { error: outcome.error, ok: false };
    }
    return {
      delivered: true,
      messageId: outcome.messageId ?? null,
      ok: true,
    };
  }

  private resolveHostId(item: AttentionQueueItem): string | null {
    if (item.hostId !== null) {
      return item.hostId;
    }
    if (this.identityStore === null) {
      return null;
    }
    const conversation = this.identityStore.getConversation(item.agentId);
    return conversation.isOk() ? conversation.value.hostId : null;
  }

  private writeFinalResolutionInTransaction(input: {
    action: AttentionResolutionAction['type'];
    actorId: string | null;
    choiceIndex: number | null;
    choiceValue: string | null;
    delivered: boolean;
    deliveredMessageId: string | null;
    deliveryIdempotencyKey: string | null;
    item: AttentionQueueItem;
    resolutionType: AttentionResolutionType;
    targetStatus: 'resolved' | 'skipped';
  }): ResolveAttentionOutcome {
    const resolvedAt = this.clock();
    const updated = this.database
      .query(
        `UPDATE attention_queue_items
         SET status = ?, resolved_at = ?, updated_at = ?, pending_intent_json = NULL
         WHERE id = ? AND status IN ('pending', 'resolving')`
      )
      .run(input.targetStatus, resolvedAt, resolvedAt, input.item.id);
    if (updated.changes !== 1) {
      return {
        item: this.getItem(input.item.id),
        message: `Attention item ${input.item.id} changed concurrently`,
        ok: false,
        reason: 'already_resolved',
      };
    }

    const inserted = this.database
      .query(
        `INSERT INTO attention_queue_resolutions (
          item_id, agent_id, item_kind, action, resolution_type,
          choice_index, choice_value, pinned_digest, target_generation,
          delivery_idempotency_key, delivered_message_id, actor_id, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.item.id,
        input.item.agentId,
        input.item.kind,
        input.action,
        input.resolutionType,
        input.choiceIndex,
        input.choiceValue,
        input.item.contentDigest,
        input.item.targetGeneration,
        input.deliveryIdempotencyKey,
        input.deliveredMessageId,
        input.actorId,
        resolvedAt
      );

    const updatedItem: AttentionQueueItem = {
      ...input.item,
      resolvedAt,
      status: input.targetStatus,
      updatedAt: resolvedAt,
    };

    const resolution: AttentionQueueResolution = {
      action: input.action,
      actorId: input.actorId,
      agentId: input.item.agentId,
      choiceIndex: input.choiceIndex,
      choiceValue: input.choiceValue,
      deliveredMessageId: input.deliveredMessageId,
      deliveryIdempotencyKey: input.deliveryIdempotencyKey,
      id: Number(inserted.lastInsertRowid),
      itemId: input.item.id,
      itemKind: input.item.kind,
      pinnedDigest: input.item.contentDigest,
      resolutionType: input.resolutionType,
      resolvedAt,
      targetGeneration: input.item.targetGeneration,
    };

    return {
      delivered: input.delivered,
      deliveryIdempotencyKey: input.deliveryIdempotencyKey,
      deliveryMessageId: input.deliveredMessageId,
      item: updatedItem,
      ok: true,
      resolution,
    };
  }

  private finalizeResolution(input: {
    action: AttentionResolutionAction['type'];
    actorId: string | null;
    choiceIndex: number | null;
    choiceValue: string | null;
    delivered: boolean;
    deliveredMessageId: string | null;
    deliveryIdempotencyKey: string | null;
    item: AttentionQueueItem;
    resolutionType: AttentionResolutionType;
    targetStatus: 'resolved' | 'skipped';
  }): ResolveAttentionOutcome {
    return this.database
      .transaction(() => this.writeFinalResolutionInTransaction(input))
      .immediate();
  }
}

export const createAttentionQueueStore = (
  source: Database | IdentityStore,
  options: AttentionQueueStoreOptions = {}
): AttentionQueueStore => new AttentionQueueStore(source, options);

export const resolveAttentionItem = (
  store: AttentionQueueStore,
  input: ResolveAttentionItemInput
): ResolveAttentionOutcome => store.resolve(input);
