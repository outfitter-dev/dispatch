import { trail } from '@ontrails/core';
import type { Result, TrailContext } from '@ontrails/core';
import { z } from 'zod';

import { authorizeAgent, registerAgent } from '../admin/store.js';
import type {
  AgentRegistration,
  AgentRegistrationInput,
  AuthorizationEvidence,
  AuthorizeAgentInput,
} from '../admin/types.js';
import { identityStoreResource } from '../services/identity.js';
import { normalizeAlias } from '../store/identity/ids.js';

const provider = z
  .enum(['claude', 'codex'])
  .describe('Native provider that owns the selected conversation');
const stationId = z
  .string()
  .regex(/^st_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
  .describe('Exact registered local station ID');
const nativeSessionId = z
  .string()
  .uuid()
  .describe('Exact provider-native session UUID selected by the operator');
const profileKey = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .describe('Exact local provider profile or account key');

const agentRegisterInput = z.object({
  alias: z
    .string()
    .trim()
    .refine((value) => normalizeAlias(value).isOk(), {
      error:
        'Alias must be 1-80 letters, numbers, dots, underscores, or hyphens; one leading @ is allowed and rs_ is reserved',
    })
    .optional()
    .describe(
      'Optional 1-80 character local alias using letters, numbers, dots, underscores, or hyphens; one leading @ is ignored, rs_ is reserved, and aliases never grant authority'
    ),
  nativeSessionId,
  profileKey,
  provider,
  stationId,
});

const agentRegistrationOutput = z.object({
  authority: z.literal('observe'),
  canonicalConversationId: z.string(),
  created: z.boolean(),
  nativeSessionId: z.string(),
  profileKey: z.string(),
  provider: z.enum(['claude', 'codex']),
  stationId: z.string(),
});

const optionalAssociation = (description: string): z.ZodOptional<z.ZodString> =>
  z.string().trim().min(1).max(256).optional().describe(description);

const agentAuthorizeInput = z.object({
  canonicalConversationId: z
    .string()
    .regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
    .describe('Full canonical logical conversation ID to authorize'),
  confirm: z
    .boolean()
    .refine((value) => value, {
      error: 'Explicit operator confirmation must be true',
    })
    .describe('Explicit operator confirmation; must be true'),
  expectedGeneration: z
    .number()
    .int()
    .nonnegative()
    .describe('Current binding generation for compare-and-set fencing'),
  nativeSessionId,
  operatorReference: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Bounded reference to the operator approval or local action'),
  processPid: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Optional corroborated process PID association; never liveness proof'
    ),
  profileKey,
  provider,
  rexBlockId: optionalAssociation(
    'Optional corroborated Rex block ID; not a verification claim'
  ),
  rexInstanceId: optionalAssociation(
    'Optional corroborated Rex instance ID; not a verification claim'
  ),
  rexServer: optionalAssociation(
    'Optional corroborated Rex server name; not a verification claim'
  ),
  rexSessionId: optionalAssociation(
    'Optional corroborated Rex session ID; not a verification claim'
  ),
  stationId,
});

const runtimeBindingOutput = z.object({
  authority: z.literal('manage'),
  boundAt: z.string(),
  conversationId: z.string(),
  endedAt: z.string().nullable(),
  generation: z.number().int().positive(),
  nativeConversationId: z.string(),
  processPid: z.number().int().positive().nullable(),
  profileKey: z.string(),
  provider: z.enum(['claude', 'codex']),
  rexBlockId: z.string().nullable(),
  rexInstanceId: z.string().nullable(),
  rexServer: z.string().nullable(),
  rexSessionId: z.string().nullable(),
  stationId: z.string(),
});

const authorizationEvidenceOutput = z.object({
  authorizedAt: z.string(),
  binding: runtimeBindingOutput,
  currentAssociationProvesLiveness: z.literal(false),
  nativeIdentityEvidence: z.literal('operator-attestation'),
  operatorReference: z.string(),
  processLivenessVerified: z.literal(false),
  rexAssociationVerified: z.literal(false),
});

const registerImplementation = (
  input: AgentRegistrationInput,
  context: TrailContext
): Result<AgentRegistration, Error> =>
  registerAgent(identityStoreResource.from(context), input);

const authorizeImplementation = (
  input: AuthorizeAgentInput,
  context: TrailContext
): Result<AuthorizationEvidence, Error> =>
  authorizeAgent(identityStoreResource.from(context), input);

const missingStationId = `st_${'0'.repeat(25)}1`;
const missingConversationId = `rs_${'0'.repeat(25)}1`;
const exampleNativeSessionId = '018f1f04-95d1-7b31-b90f-fdfb913ad650';

export const agentRegister = trail('agent.register', {
  description:
    'Register or resume an exact local native session as an observe-only logical identity',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        nativeSessionId: exampleNativeSessionId,
        profileKey: 'default',
        provider: 'codex',
        stationId: missingStationId,
      },
      name: 'Reject a missing station without seeding mock identity state',
    },
  ],
  idempotent: true,
  implementation: registerImplementation,
  input: agentRegisterInput,
  intent: 'write',
  meta: { intendedSurface: 'cli-only' },
  output: agentRegistrationOutput,
  permit: 'public',
  resources: [identityStoreResource],
});

export const agentAuthorize = trail('agent.authorize', {
  description:
    'Record explicit local operator authority for one exact native identity generation',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        canonicalConversationId: missingConversationId,
        confirm: true,
        expectedGeneration: 0,
        nativeSessionId: exampleNativeSessionId,
        operatorReference: 'example:missing-identity',
        profileKey: 'default',
        provider: 'codex',
        stationId: missingStationId,
      },
      name: 'Reject a missing identity without seeding mock identity state',
    },
  ],
  idempotent: true,
  implementation: authorizeImplementation,
  input: agentAuthorizeInput,
  intent: 'write',
  meta: { intendedSurface: 'cli-only' },
  output: authorizationEvidenceOutput,
  permit: 'public',
  resources: [identityStoreResource],
});
