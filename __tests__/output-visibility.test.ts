import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerAgent } from '../src/admin/store.js';
import {
  inspectTerminalScreen,
  readBoundedLastAssistantTurn,
  readLatestActorReply,
} from '../src/runtime/output-visibility.js';
import { parseRexCapabilities } from '../src/runtime/rex-capabilities.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { InboxStore } from '../src/store/inbox/store.js';

describe('Tiered output visibility', () => {
  test('reads latest actor reply from InboxStore as primary output', () => {
    const identity = openIdentityStore(':memory:').unwrap();
    try {
      const station = identity.ensureStation({ name: 'local' }).unwrap();
      const worker = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad901',
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      }).unwrap();
      const coordinator = registerAgent(identity, {
        nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad902',
        profileKey: 'default',
        provider: 'claude',
        stationId: station.id,
      }).unwrap();

      const inbox = new InboxStore(identity);
      const sent = inbox
        .send({
          activation: 'inbox_only',
          body: 'Work complete: PR #42 is ready.',
          idempotencyKey: 'reply-1',
          recipientReference: coordinator.canonicalConversationId,
          senderActorId: worker.canonicalConversationId,
          stationId: station.id,
        })
        .unwrap();

      const output = readLatestActorReply(
        identity,
        worker.canonicalConversationId
      ).unwrap();
      expect(output).toEqual({
        messageId: sent.id,
        source: 'reply',
        text: 'Work complete: PR #42 is ready.',
      });
    } finally {
      identity.close();
    }
  });

  test('reads bounded last assistant turn from Codex/Claude JSONL transcripts, caps bytes, and refuses symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dispatch-transcript-'));
    try {
      const transcript = join(dir, 'rollout.jsonl');
      writeFileSync(
        transcript,
        [
          JSON.stringify({ content: 'Run the test suite', role: 'user' }),
          JSON.stringify({
            id: 'turn-1',
            payload: {
              content: [{ text: 'First assistant note', type: 'output_text' }],
              role: 'assistant',
            },
            type: 'response_item',
          }),
          JSON.stringify({
            payload: {
              content: [
                {
                  text: `Final summary: ${'A'.repeat(400)}`,
                  type: 'output_text',
                },
              ],
              role: 'assistant',
            },
            turn_id: 'turn-2',
            type: 'response_item',
          }),
        ].join('\n')
      );

      const bounded = readBoundedLastAssistantTurn(transcript, {
        maxBytes: 256,
      }).unwrap();
      expect(bounded.source).toBe('transcript');
      expect(bounded.turnId).toBe('turn-2');
      expect(bounded.truncated).toBe(true);
      expect(bounded.text?.startsWith('Final summary: ')).toBe(true);
      expect(
        new TextEncoder().encode(bounded.text ?? '').byteLength
      ).toBeLessThanOrEqual(256);

      // Symlinks are refused (O_NOFOLLOW).
      const linkPath = join(dir, 'link.jsonl');
      symlinkSync(transcript, linkPath);
      expect(readBoundedLastAssistantTurn(linkPath).isErr()).toBe(true);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('inspectTerminalScreen gates live-screen format option on Rex capabilities', () => {
    let seenArgs: Record<string, unknown> = {};
    const caps102 = parseRexCapabilities(
      'unix:///tmp/rex.sock',
      {
        block_types: [
          {
            creator: 'com.superlogical.terminal',
            methods: [
              {
                args_schema: { properties: { format: {}, region: {} } },
                name: 'format',
              },
            ],
          },
        ],
        methods: [{ name: 'target.resolve' }],
      },
      { instance_id: 'inst-1', rex_version: '1.0.2-preview.2' }
    );

    const result = inspectTerminalScreen('unix:///tmp/rex.sock', 'block:1', {
      capabilities: caps102,
      invoke: (args) => {
        const argIdx = args.indexOf('--args');
        const rawArg = argIdx === -1 ? undefined : args[argIdx + 1];
        if (rawArg !== undefined) {
          seenArgs = JSON.parse(rawArg) as Record<string, unknown>;
        }
        return {
          block_id: 'block:1',
          data: 'live screen text',
          live_screen_only: true,
          session_id: 'session:1',
          truncated: false,
        };
      },
    }).unwrap();

    expect(seenArgs.use_live_screen).toBe(true);
    expect(result).toEqual({
      blockId: 'block:1',
      liveScreenOnly: true,
      sessionId: 'session:1',
      source: 'screen',
      text: 'live screen text',
      truncated: false,
    });
  });
});
