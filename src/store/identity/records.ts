import type {
  Conversation,
  NativeKey,
  Provider,
  RuntimeBinding,
  RuntimeBindingInput,
  Host,
} from './types.js';

export interface ConversationRow {
  created_at: string;
  id: string;
  parent_id: string | null;
  provider: Provider;
  host_id: string;
}

export interface HostRow {
  created_at: string;
  id: string;
  name: string;
}

export interface BindingRow {
  authority: 'manage' | 'observe';
  bound_at: string;
  conversation_id: string;
  ended_at: string | null;
  generation: number;
  launched_cli_version: string | null;
  native_conversation_id: string;
  process_pid: number | null;
  profile_key: string;
  provider: Provider;
  rex_block_id: string | null;
  rex_instance_id: string | null;
  rex_server: string | null;
  rex_session_id: string | null;
  host_id: string;
}

export const conversationFromRow = (row: ConversationRow): Conversation => ({
  createdAt: row.created_at,
  hostId: row.host_id,
  id: row.id,
  parentId: row.parent_id,
  provider: row.provider,
});

export const hostFromRow = (row: HostRow): Host => ({
  createdAt: row.created_at,
  id: row.id,
  name: row.name,
});

export const bindingFromRow = (row: BindingRow): RuntimeBinding => ({
  authority: row.authority,
  boundAt: row.bound_at,
  conversationId: row.conversation_id,
  endedAt: row.ended_at,
  generation: row.generation,
  hostId: row.host_id,
  launchedCliVersion: row.launched_cli_version,
  nativeConversationId: row.native_conversation_id,
  processPid: row.process_pid,
  profileKey: row.profile_key,
  provider: row.provider,
  rexBlockId: row.rex_block_id,
  rexInstanceId: row.rex_instance_id,
  rexServer: row.rex_server,
  rexSessionId: row.rex_session_id,
});

export const nativeKeyFromBindingInput = (
  input: RuntimeBindingInput
): NativeKey => ('nativeKey' in input ? input.nativeKey : input);

export const nativeKeyValues = (
  input: NativeKey
): [string, Provider, string, string] => [
  input.hostId,
  input.provider,
  input.profileKey.trim(),
  input.nativeConversationId.trim(),
];

export const desiredBinding = (
  input: RuntimeBindingInput,
  generation: number
): RuntimeBinding => {
  const nativeKey = nativeKeyFromBindingInput(input);
  return {
    authority: input.authority ?? 'observe',
    boundAt: '',
    conversationId: input.conversationId,
    endedAt: null,
    generation,
    hostId: nativeKey.hostId,
    launchedCliVersion: input.launchedCliVersion ?? null,
    nativeConversationId: nativeKey.nativeConversationId.trim(),
    processPid: input.processPid ?? null,
    profileKey: nativeKey.profileKey.trim(),
    provider: nativeKey.provider,
    rexBlockId: input.rexBlockId ?? null,
    rexInstanceId: input.rexInstanceId ?? null,
    rexServer: input.rexServer ?? null,
    rexSessionId: input.rexSessionId ?? null,
  };
};

export const bindingsEqual = (
  row: BindingRow,
  desired: RuntimeBinding
): boolean =>
  row.authority === desired.authority &&
  row.native_conversation_id === desired.nativeConversationId &&
  row.process_pid === desired.processPid &&
  row.profile_key === desired.profileKey &&
  row.provider === desired.provider &&
  row.rex_block_id === desired.rexBlockId &&
  row.rex_instance_id === desired.rexInstanceId &&
  row.rex_server === desired.rexServer &&
  row.rex_session_id === desired.rexSessionId &&
  row.host_id === desired.hostId;
