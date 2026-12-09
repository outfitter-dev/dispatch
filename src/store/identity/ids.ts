import { randomBytes } from 'node:crypto';

import * as Trails from '@ontrails/core';

import type { IdentityIdKind } from './types.js';

const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
const canonicalPattern = /^(rs|ho|st)_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

export const createIdentityId = (kind: IdentityIdKind): string => {
  let value = BigInt(`0x${randomBytes(16).toString('hex')}`);
  let payload = '';
  for (let index = 0; index < 26; index += 1) {
    payload = `${alphabet.charAt(Number(value % 32n))}${payload}`;
    value /= 32n;
  }
  return `${kind}_${payload}`;
};

export const validateIdentityId = (
  value: string,
  kind: IdentityIdKind
): Trails.Result<string, Trails.ValidationError> => {
  const matchesKind =
    kind === 'ho'
      ? value.startsWith('ho_') || value.startsWith('st_')
      : value.startsWith(`${kind}_`);
  if (!canonicalPattern.test(value) || !matchesKind) {
    return Trails.Result.err(
      new Trails.ValidationError(`Invalid ${kind} identity`)
    );
  }
  return Trails.Result.ok(value);
};

export const normalizeAlias = (
  alias: string
): Trails.Result<
  { display: string; normalized: string },
  Trails.ValidationError
> => {
  const display = alias.trim().replace(/^@/, '');
  const normalized = display.toLocaleLowerCase('en-US');
  if (normalized.startsWith('rs_')) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Conversation aliases cannot use the reserved rs_ identity prefix'
      )
    );
  }
  if (
    display.length === 0 ||
    display.length > 80 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(display)
  ) {
    return Trails.Result.err(
      new Trails.ValidationError('Invalid conversation alias')
    );
  }
  return Trails.Result.ok({ display, normalized });
};
