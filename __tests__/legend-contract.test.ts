import { describe, expect, test } from 'bun:test';

import { hooks } from '@skillset/legend/hooks';
import { payloads } from '@skillset/legend/payloads';

import { sanitizeHookPayload } from '../src/hooks/capture.js';
import {
  findHostReading,
  readAgentEnvironment,
  readProviderSessionEnv,
  readRuntimeHostEnv,
} from '../src/hooks/environment.js';
import {
  mergeHookSettings,
  registeredHookEvents,
} from '../src/hooks/installation-config.js';
import type { HookProvider } from '../src/hooks/legend.js';
import {
  isLegendNativeHookEvent,
  isSupportedHookEvent,
} from '../src/hooks/legend.js';
import { parseHookRecord } from '../src/ingress/hook-record.js';
import { validateNativeEnvelope } from '../src/store/observations/validation.js';

const PROVIDERS: readonly HookProvider[] = ['claude', 'codex'];
const encoder = new TextEncoder();

const toIngressRecord = (
  metadata: Readonly<Record<string, boolean | string>>
): Uint8Array =>
  encoder.encode(
    JSON.stringify({
      captured_at: '2026-12-09T00:00:00.000Z',
      schema_version: 1,
      ...metadata,
    })
  );

describe('@skillset/legend hook registration contract', () => {
  test('every hook event registered by Dispatch exists in the pinned legend for its provider', () => {
    for (const provider of PROVIDERS) {
      const registered = registeredHookEvents(provider);
      expect(registered.length).toBeGreaterThan(0);

      for (const eventName of registered) {
        expect(isLegendNativeHookEvent(provider, eventName)).toBe(true);
        expect(Object.hasOwn(hooks.providers[provider].events, eventName)).toBe(
          true
        );
        expect(isSupportedHookEvent(provider, eventName)).toBe(true);
      }

      const settings: Record<string, unknown> = {};
      const merged = mergeHookSettings({
        bundlePath: '/tmp/dispatch-next/hook-capture.js',
        provider,
        runtimePath: '/tmp/bin/bun',
        settings,
        timeoutPath: '/tmp/bin/gtimeout',
        wrapperPath: '/tmp/dispatch-next/hook-capture-wrapper.sh',
      });
      expect(merged.addedEvents).toEqual([...registered]);
    }
  });

  test('keeps provider-specific events scoped to their provider', () => {
    expect(isLegendNativeHookEvent('claude', 'Notification')).toBe(true);
    expect(isLegendNativeHookEvent('claude', 'PostToolUseFailure')).toBe(true);
    expect(isLegendNativeHookEvent('claude', 'StopFailure')).toBe(true);
    expect(isLegendNativeHookEvent('claude', 'SessionEnd')).toBe(true);

    expect(isLegendNativeHookEvent('codex', 'Notification')).toBe(false);
    expect(isSupportedHookEvent('codex', 'Notification')).toBe(false);
    expect(isSupportedHookEvent('codex', 'PostToolUseFailure')).toBe(false);
    expect(isSupportedHookEvent('codex', 'StopFailure')).toBe(false);
    expect(isSupportedHookEvent('claude', 'Interrupt')).toBe(false);

    // Codex payloads legend models SessionEnd and Interrupt even though the
    // pinned hooks.json inventory does not register them yet.
    expect(registeredHookEvents('codex')).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'Stop',
    ]);
    expect(isSupportedHookEvent('codex', 'SessionEnd')).toBe(true);
    expect(isSupportedHookEvent('codex', 'Interrupt')).toBe(true);
  });
});

describe('@skillset/legend payload sanitization contract', () => {
  test('sanitizes recorded Claude payloads and withholds text content by default', () => {
    const claudeCases: readonly {
      expected: Readonly<Record<string, boolean | string>>;
      name: string;
      payload: Readonly<Record<string, unknown>>;
    }[] = [
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'SessionStart',
          model: 'claude-sonnet-4-6',
          native_source: 'startup',
          permission_mode: 'default',
          session_id: 'claude-session-1',
          source: 'claude',
          transcript_path: '/tmp/claude/session-1.jsonl',
        },
        name: 'SessionStart',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'SessionStart',
          model: 'claude-sonnet-4-6',
          permission_mode: 'default',
          session_id: 'claude-session-1',
          source: 'startup',
          transcript_path: '/tmp/claude/session-1.jsonl',
        },
      },
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'UserPromptSubmit',
          permission_mode: 'default',
          prompt_id: 'prompt-42',
          session_id: 'claude-session-1',
          source: 'claude',
        },
        name: 'UserPromptSubmit withholds prompt text',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'UserPromptSubmit',
          permission_mode: 'default',
          prompt: 'secret user prompt text that must never be stored',
          prompt_id: 'prompt-42',
          session_id: 'claude-session-1',
          turn_id: 'wrong-provider-turn-key',
        },
      },
      {
        expected: {
          agent_id: 'subagent-1',
          agent_type: 'Explore',
          cwd: '/repo/worktree',
          hook_event_name: 'PreToolUse',
          permission_mode: 'acceptEdits',
          prompt_id: 'prompt-42',
          session_id: 'claude-session-1',
          source: 'claude',
          tool_name: 'Bash',
          tool_use_id: 'toolu_01',
        },
        name: 'PreToolUse drops tool_input',
        payload: {
          agent_id: 'subagent-1',
          agent_type: 'Explore',
          cwd: '/repo/worktree',
          hook_event_name: 'PreToolUse',
          permission_mode: 'acceptEdits',
          prompt_id: 'prompt-42',
          session_id: 'claude-session-1',
          tool_input: { command: 'cat ~/.ssh/id_rsa' },
          tool_name: 'Bash',
          tool_use_id: 'toolu_01',
        },
      },
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'Stop',
          prompt_id: 'prompt-42',
          session_id: 'claude-session-1',
          source: 'claude',
          stop_hook_active: false,
        },
        name: 'Stop withholds last_assistant_message',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'Stop',
          last_assistant_message: 'confidential assistant response',
          prompt_id: 'prompt-42',
          session_id: 'claude-session-1',
          stop_hook_active: false,
        },
      },
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'Notification',
          notification_type: 'permission_prompt',
          session_id: 'claude-session-1',
          source: 'claude',
        },
        name: 'Notification drops message and out-of-scope fields',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'Notification',
          message: 'Allow Bash to run secret command?',
          notification_type: 'permission_prompt',
          session_id: 'claude-session-1',
          source: 'startup',
          stop_hook_active: true,
          tool_name: 'Bash',
        },
      },
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'SessionEnd',
          reason: 'prompt_input_exit',
          session_id: 'claude-session-1',
          source: 'claude',
        },
        name: 'SessionEnd reads reason',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'SessionEnd',
          reason: 'prompt_input_exit',
          session_id: 'claude-session-1',
        },
      },
    ];

    for (const sample of claudeCases) {
      const sanitized = sanitizeHookPayload(sample.payload, 'claude');
      expect(sanitized, sample.name).toEqual(sample.expected);
      expect(sanitized).not.toHaveProperty('prompt');
      expect(sanitized).not.toHaveProperty('last_assistant_message');
      expect(sanitized).not.toHaveProperty('tool_input');
      expect(sanitized).not.toHaveProperty('message');

      if (sanitized !== null) {
        const parsed = parseHookRecord(toIngressRecord(sanitized));
        expect(parsed.provider, sample.name).toBe('claude');
        expect(parsed.envelope, sample.name).not.toBeNull();
        if (parsed.envelope !== null) {
          expect(validateNativeEnvelope(parsed.envelope).isOk()).toBe(true);
        }
      }
    }
  });

  test('sanitizes recorded Codex payloads and withholds text content by default', () => {
    const codexCases: readonly {
      expected: Readonly<Record<string, boolean | string>>;
      name: string;
      payload: Readonly<Record<string, unknown>>;
    }[] = [
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'SessionStart',
          model: 'gpt-5.4',
          native_source: 'startup',
          permission_mode: 'default',
          session_id: 'codex-session-1',
          source: 'codex',
          transcript_path: '/tmp/codex/session-1.jsonl',
        },
        name: 'SessionStart',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'SessionStart',
          model: 'gpt-5.4',
          permission_mode: 'default',
          session_id: 'codex-session-1',
          source: 'startup',
          transcript_path: '/tmp/codex/session-1.jsonl',
          turn_id: 'ignored-out-of-scope-on-session-start',
        },
      },
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'UserPromptSubmit',
          model: 'gpt-5.4',
          permission_mode: 'default',
          session_id: 'codex-session-1',
          source: 'codex',
          turn_id: 'turn-7',
        },
        name: 'UserPromptSubmit withholds prompt text',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'UserPromptSubmit',
          model: 'gpt-5.4',
          permission_mode: 'default',
          prompt: 'private user instructions',
          prompt_id: 'wrong-provider-prompt-key',
          session_id: 'codex-session-1',
          turn_id: 'turn-7',
        },
      },
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'PostToolUse',
          model: 'gpt-5.4',
          session_id: 'codex-session-1',
          source: 'codex',
          tool_name: 'Bash',
          tool_use_id: 'call_123',
          turn_id: 'turn-7',
        },
        name: 'PostToolUse drops tool_input and tool_response',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'PostToolUse',
          model: 'gpt-5.4',
          session_id: 'codex-session-1',
          tool_input: { command: 'env' },
          tool_name: 'Bash',
          tool_response: 'SECRET_TOKEN=123',
          tool_use_id: 'call_123',
          turn_id: 'turn-7',
        },
      },
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'Stop',
          model: 'gpt-5.4',
          session_id: 'codex-session-1',
          source: 'codex',
          stop_hook_active: true,
          turn_id: 'turn-7',
        },
        name: 'Stop withholds last_assistant_message',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'Stop',
          last_assistant_message: 'private assistant output',
          model: 'gpt-5.4',
          session_id: 'codex-session-1',
          stop_hook_active: true,
          turn_id: 'turn-7',
        },
      },
      {
        expected: {
          cwd: '/repo/worktree',
          hook_event_name: 'Interrupt',
          model: 'gpt-5.4',
          session_id: 'codex-session-1',
          source: 'codex',
          turn_id: 'turn-7',
        },
        name: 'Interrupt remains accepted for historical/schema records',
        payload: {
          cwd: '/repo/worktree',
          hook_event_name: 'Interrupt',
          model: 'gpt-5.4',
          session_id: 'codex-session-1',
          turn_id: 'turn-7',
        },
      },
    ];

    for (const sample of codexCases) {
      const sanitized = sanitizeHookPayload(sample.payload, 'codex');
      expect(sanitized, sample.name).toEqual(sample.expected);
      expect(sanitized).not.toHaveProperty('prompt');
      expect(sanitized).not.toHaveProperty('last_assistant_message');
      expect(sanitized).not.toHaveProperty('tool_input');
      expect(sanitized).not.toHaveProperty('tool_response');

      if (sanitized !== null) {
        const parsed = parseHookRecord(toIngressRecord(sanitized));
        expect(parsed.provider, sample.name).toBe('codex');
        expect(parsed.envelope, sample.name).not.toBeNull();
        if (parsed.envelope !== null) {
          expect(validateNativeEnvelope(parsed.envelope).isOk()).toBe(true);
        }
      }
    }
  });

  test('every text-kind field in the payloads legend is never emitted by sanitizeHookPayload', () => {
    const textNativeFields = Object.values(payloads.fields)
      .filter((field) => field?.kind === 'text')
      .flatMap((field) =>
        PROVIDERS.flatMap(
          (provider) => field?.providers[provider].nativeFields ?? []
        )
      );
    expect(textNativeFields).toContain('prompt');
    expect(textNativeFields).toContain('last_assistant_message');

    for (const provider of PROVIDERS) {
      const promptPayload = sanitizeHookPayload(
        {
          hook_event_name: 'UserPromptSubmit',
          prompt: 'secret',
          session_id: 'sess-1',
        },
        provider
      );
      const stopPayload = sanitizeHookPayload(
        {
          hook_event_name: 'Stop',
          last_assistant_message: 'secret',
          session_id: 'sess-1',
        },
        provider
      );
      for (const fieldName of textNativeFields) {
        expect(promptPayload).not.toHaveProperty(fieldName);
        expect(stopPayload).not.toHaveProperty(fieldName);
      }
    }
  });
});

describe('@skillset/legend session and host environment contract', () => {
  test('reads Claude session and Rex host environment fixtures', () => {
    const snapshot = readAgentEnvironment({
      CLAUDECODE: '1',
      CLAUDE_CODE_REMOTE: 'true',
      CLAUDE_CODE_REMOTE_SESSION_ID: 'session_remote_1',
      CLAUDE_CODE_SESSION_ID: 'claude-sess-123',
      CLAUDE_PID: '4242',
      CLAUDE_PROJECT_DIR: '/repo/dispatch-next',
      REX_BLOCK: 'blk-01',
      REX_SERVER: 'local',
      REX_SESSION: 'radio-test',
    });

    expect(snapshot.session.distinctiveProviders).toEqual(['claude']);
    expect(snapshot.session.detectedProvider).toBe('claude');
    expect(snapshot.session.facts).toEqual({
      processPid: 4242,
      projectDir: '/repo/dispatch-next',
      provider: 'claude',
      remote: true,
      remoteSessionId: 'session_remote_1',
      sessionId: 'claude-sess-123',
      threadId: null,
    });
    expect(snapshot.hosts.rex).toEqual({
      blockId: 'blk-01',
      server: 'local',
      session: 'radio-test',
    });
    expect(findHostReading(snapshot.hosts.hosts, 'rex')).toEqual({
      fields: {
        pane: 'blk-01',
        session: 'radio-test',
        socket: 'local',
      },
      host: 'rex',
      sources: {
        pane: 'REX_BLOCK',
        session: 'REX_SESSION',
        socket: 'REX_SERVER',
      },
    });
  });

  test('reads Codex session environment fixtures', () => {
    const session = readProviderSessionEnv({
      CODEX_PERMISSION_PROFILE: 'default',
      CODEX_SANDBOX: 'seatbelt',
      CODEX_SESSION_ID: 'codex-sess-456',
      CODEX_THREAD_ID: 'thread-789',
      CODEX_TOOL_CALL_ID: 'call-1',
      CODEX_VERSION: '0.164.0',
    });

    expect(session.distinctiveProviders).toEqual(['codex']);
    expect(session.detectedProvider).toBe('codex');
    expect(session.facts).toEqual({
      processPid: null,
      projectDir: null,
      provider: 'codex',
      remote: false,
      remoteSessionId: null,
      sessionId: 'codex-sess-456',
      threadId: 'thread-789',
    });
  });

  test('withholds personal session environment data by default (personal: false)', () => {
    const env = {
      CURSOR_PROJECT_DIR: '/repo/dispatch-next',
      CURSOR_USER_EMAIL: 'private-user@example.com',
      CURSOR_VERSION: '1.2.3',
    };

    const defaultReading = readProviderSessionEnv(env);
    expect(defaultReading.detectedProvider).toBe('cursor');
    expect(defaultReading.providers.cursor?.vars.CURSOR_USER_EMAIL).toEqual({
      evidence: 'documented',
      role: 'user-email',
      sharedWith: [],
      status: 'withheld',
    });
    expect(JSON.stringify(defaultReading)).not.toContain(
      'private-user@example.com'
    );

    const optInReading = readProviderSessionEnv(env, { personal: true });
    expect(optInReading.providers.cursor?.vars.CURSOR_USER_EMAIL).toEqual({
      evidence: 'documented',
      role: 'user-email',
      sharedWith: [],
      status: 'read',
      value: 'private-user@example.com',
    });
  });

  test('does not guess a single provider when inherited env matches multiple providers', () => {
    const session = readProviderSessionEnv({
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 'claude-1',
      CODEX_SESSION_ID: 'codex-1',
      CODEX_THREAD_ID: 'thread-1',
    });

    expect(session.distinctiveProviders).toEqual(['claude', 'codex']);
    expect(session.detectedProvider).toBeNull();
    expect(session.facts).toBeNull();
  });

  test('detects layered hosts and applies legend hides rules', () => {
    const hosts = readRuntimeHostEnv({
      CMUX_SURFACE_ID: 'cmux-surf-1',
      CMUX_WORKSPACE_ID: 'cmux-ws-1',
      GHOSTTY_SURFACE_ID: 'ghostty-surf-1',
      REX_BLOCK: 'blk-2',
      REX_SERVER: 'studio',
      REX_SESSION: 'radio-test',
      TMUX: '/tmp/tmux-501/default,123,0',
      TMUX_PANE: '%4',
    });

    expect(hosts.hosts.map((entry) => entry.host)).toEqual([
      'rex',
      'cmux',
      'tmux',
    ]);
    expect(findHostReading(hosts.hosts, 'ghostty')).toBeNull();
    expect(hosts.rex).toEqual({
      blockId: 'blk-2',
      server: 'studio',
      session: 'radio-test',
    });
    expect(findHostReading(hosts.hosts, 'tmux')?.fields).toEqual({
      pane: '%4',
    });
  });
});
