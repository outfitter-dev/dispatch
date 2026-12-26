import type {
  managedLaunchReservation,
  ManagedLaunchReservation,
} from './launch-reservation.js';

export type Provider = 'antigravity' | 'claude' | 'codex';
export type RuntimeAuthority = 'manage' | 'observe';

export type Host = Readonly<{
  createdAt: string;
  id: string;
  name: string;
}>;

export type Conversation = Readonly<{
  createdAt: string;
  id: string;
  parentId: string | null;
  provider: Provider;
  hostId: string;
}>;

export type NativeKey = Readonly<{
  nativeConversationId: string;
  profileKey: string;
  provider: Provider;
  hostId: string;
}>;

/** A persisted routing association; current status does not prove liveness. */
export type RuntimeBinding = Readonly<{
  authority: RuntimeAuthority;
  boundAt: string;
  conversationId: string;
  endedAt: string | null;
  generation: number;
  /** Version the provider CLI reported when Dispatch launched it, if known. */
  launchedCliVersion: string | null;
  nativeConversationId: string;
  processPid: number | null;
  profileKey: string;
  provider: Provider;
  rexBlockId: string | null;
  rexInstanceId: string | null;
  rexServer: string | null;
  rexSessionId: string | null;
  hostId: string;
}>;

export type IdentityIdKind = 'ho' | 'rs';

export type IdentityStoreDependencies = Readonly<{
  clock: () => string;
  idGenerator: (kind: IdentityIdKind) => string;
}>;

export type RegisterConversationInput = NativeKey &
  Readonly<{
    alias?: string;
    parentId?: string;
  }>;

type RuntimeLocation = Readonly<{
  [managedLaunchReservation]?: ManagedLaunchReservation;
  authority?: RuntimeAuthority;
  conversationId: string;
  expectedGeneration: number;
  launchedCliVersion?: string;
  processPid?: number;
  /** Advance an otherwise-identical binding after a fresh authority decision. */
  renewGeneration?: boolean;
  rexBlockId?: string;
  rexInstanceId?: string;
  rexServer?: string;
  rexSessionId?: string;
}>;

/**
 * Runtime callers may pass the native provenance as a named value. The flat
 * form remains convenient for provider adapters that already hold these
 * fields independently.
 */
export type RuntimeBindingInput = RuntimeLocation &
  (NativeKey | Readonly<{ nativeKey: NativeKey }>);

export type ResolveConversationInput = Readonly<{
  provider?: Provider;
  reference: string;
  /** Scope for a reference that names no host. Every host when absent. */
  hostId?: string;
}>;

export type ProviderArchiveStatus =
  | 'failed'
  | 'pending'
  | 'synced'
  | 'unsupported';

export type ProviderArchiveState = Readonly<{
  error: string | null;
  status: ProviderArchiveStatus;
  syncedAt: string | null;
}>;

/** Canonical archive state for one conversation; null fields mean active. */
export type ConversationArchive = Readonly<{
  archiveReason: string | null;
  archivedAt: string | null;
  providerArchive: ProviderArchiveState | null;
}>;

export type ProviderArchiveAction = 'archive' | 'unarchive';

/** The right to make one provider archive call; see `ProviderSyncRepository`. */
export type ProviderSyncClaim = Readonly<{
  action: ProviderArchiveAction;
  force: boolean;
  token: string;
}>;

export type ProviderArchiveOutcome =
  | Readonly<{ status: 'synced' }>
  | Readonly<{ reason: string; status: 'pending' | 'unsupported' }>
  | Readonly<{ error: string; status: 'failed' }>;
