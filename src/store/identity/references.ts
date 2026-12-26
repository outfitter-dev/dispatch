import * as Trails from '@ontrails/core';

import type { IdentityStoreError } from './errors.js';
import { normalizeAlias } from './ids.js';
import type { Provider } from './types.js';

export interface NormalizedAlias {
  display: string;
  normalized: string;
}

export interface AliasReference {
  alias: NormalizedAlias;
  /** Normalized host name from the reference, when it names one. */
  hostName: string | undefined;
  provider: Provider | undefined;
}

interface Qualifiers {
  aliasInput: string;
  hostInput: string | undefined;
  provider: Provider | undefined;
}

const PROVIDERS = [
  'antigravity',
  'claude',
  'codex',
] as const satisfies readonly Provider[];

/** Names every provider in SQL, so that alias lookups can use their index. */
export const anyProviderSql = PROVIDERS.map((name) => `'${name}'`).join(', ');

const isProvider = (value: string): value is Provider =>
  PROVIDERS.some((name) => name === value);

export const normalizeHostName = (name: string): string =>
  name.trim().toLocaleLowerCase('en-US');

/**
 * Reads the qualifiers from the right, because an alias has no slash and a
 * host name may have one. A segment beside the alias that is a provider name
 * is always the provider.
 */
const splitQualifiers = (raw: string): Qualifiers => {
  const aliasStart = raw.lastIndexOf('/');
  if (aliasStart === -1) {
    return { aliasInput: raw, hostInput: undefined, provider: undefined };
  }
  const aliasInput = raw.slice(aliasStart + 1);
  const qualifier = raw.slice(0, aliasStart);
  if (isProvider(qualifier)) {
    return { aliasInput, hostInput: undefined, provider: qualifier };
  }
  const providerStart = qualifier.lastIndexOf('/');
  const beside = qualifier.slice(providerStart + 1);
  return providerStart !== -1 && isProvider(beside)
    ? {
        aliasInput,
        hostInput: qualifier.slice(0, providerStart),
        provider: beside,
      }
    : { aliasInput, hostInput: qualifier, provider: undefined };
};

/**
 * Parses `alias`, `provider/alias`, `host/alias` and `host/provider/alias`.
 * The result only says where to look. Callers act on the canonical ID that the
 * store resolves.
 */
export const parseAliasReference = (
  reference: string,
  requestedProvider: Provider | undefined
): Trails.Result<AliasReference, IdentityStoreError> => {
  const { aliasInput, hostInput, provider } = splitQualifiers(
    reference.trim().replace(/^@/, '')
  );
  if (
    requestedProvider !== undefined &&
    provider !== undefined &&
    requestedProvider !== provider
  ) {
    return Trails.Result.err(
      new Trails.ConflictError('Provider qualifier does not match request')
    );
  }
  const alias = normalizeAlias(aliasInput);
  if (alias.isErr()) {
    return alias;
  }
  const hostName =
    hostInput === undefined ? undefined : normalizeHostName(hostInput);
  if (hostName === '') {
    return Trails.Result.err(
      new Trails.ValidationError('Conversation reference names no host')
    );
  }
  return Trails.Result.ok({
    alias: alias.value,
    hostName,
    provider: requestedProvider ?? provider,
  });
};

/**
 * Writes the shortest reference that reads back as the same agent. Parsing
 * drops one leading `@`, so a host name that starts with one gets a second.
 */
export const formatAliasAddress = (
  input: Readonly<{
    alias: string;
    hostName: string;
    provider: Provider;
    sharedAcrossProviders: boolean;
  }>
): string => {
  const { alias, hostName, provider } = input;
  const short = `${hostName}/${alias}`;
  const address =
    input.sharedAcrossProviders || splitQualifiers(short).hostInput !== hostName
      ? `${hostName}/${provider}/${alias}`
      : short;
  return address.startsWith('@') ? `@${address}` : address;
};
