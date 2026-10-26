import { createHash, randomUUID } from 'node:crypto';

import * as Trails from '@ontrails/core';

import type {
  EvidenceProvenance,
  InboxStoreDependencies,
  ProvenanceKind,
  SendMessageInput,
  UnknownReason,
} from './types.js';

export const defaultInboxStoreDependencies: InboxStoreDependencies = {
  attemptIdGenerator: randomUUID,
  clock: () => new Date().toISOString(),
  messageIdGenerator: randomUUID,
};

export const validateBoundedText = (
  value: string,
  label: string,
  maximumBytes: number
): Trails.Result<string, Trails.ValidationError> => {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    Buffer.byteLength(trimmed, 'utf-8') > maximumBytes
  ) {
    return Trails.Result.err(new Trails.ValidationError(`Invalid ${label}`));
  }
  return Trails.Result.ok(trimmed);
};

export const validateBody = (
  body: string
): Trails.Result<string, Trails.ValidationError> => {
  if (body.length === 0 || Buffer.byteLength(body, 'utf-8') > 65_536) {
    return Trails.Result.err(
      new Trails.ValidationError('Invalid message body')
    );
  }
  return Trails.Result.ok(body);
};

const isProvenanceKind = (value: string): value is ProvenanceKind =>
  value === 'native_tool' ||
  value === 'operator' ||
  value === 'provider_evidence';

export const validateProvenance = (
  provenance: EvidenceProvenance
): Trails.Result<EvidenceProvenance, Trails.ValidationError> => {
  if (!isProvenanceKind(provenance.kind)) {
    return Trails.Result.err(
      new Trails.ValidationError('Invalid provenance kind')
    );
  }
  const reference = validateBoundedText(
    provenance.reference,
    'provenance reference',
    512
  );
  return reference.isErr()
    ? reference
    : Trails.Result.ok({ kind: provenance.kind, reference: reference.value });
};

export const isUnknownReason = (value: string): value is UnknownReason =>
  value === 'connection_lost' ||
  value === 'process_interrupted' ||
  value === 'provider_result_unavailable' ||
  value === 'timeout';

export const admissionScope = (input: SendMessageInput): string =>
  `${input.stationId}:${input.senderActorId}`;

export const payloadDigest = (input: {
  activation: string;
  body: string;
  recipientProvider: string | null;
  recipientReference: string;
  replyTo: string | null;
  senderActorId: string;
  stationId: string;
}): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        input.stationId,
        input.senderActorId,
        input.recipientProvider,
        input.recipientReference.trim(),
        input.body,
        input.replyTo,
        input.activation,
      ])
    )
    .digest('hex');
