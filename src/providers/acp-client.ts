import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import type {
  ClientContext,
  McpServer,
  NewSessionRequest,
  PromptResponse,
  RequestPermissionRequest,
  SessionNotification,
} from '@agentclientprotocol/sdk';

const DEFAULT_DEADLINE_MS = 60_000;
const EXIT_GRACE_MS = 150;

type AcpOptions = Readonly<{
  executable: string;
  args: readonly string[];
  cwd: string;
  sessionId?: string;
  requireLoad?: boolean;
  mcpServers?: readonly McpServer[];
  onUpdate?: (update: SessionNotification) => void;
  allowToolOnce?: (call: RequestPermissionRequest['toolCall']) => boolean;
  deadlineMs?: number;
}>;

type LocalAcpSession = Readonly<{
  id: string;
  prompt: (text: string) => Promise<PromptResponse>;
}>;

/** The ACP handshake rejected the client before session/new could be sent. */
export class AcpSessionNotCreatedError extends Error {
  override readonly name = 'AcpSessionNotCreatedError';
}

const openSession = async (agent: ClientContext, options: AcpOptions) => {
  const info = await agent.request(methods.agent.initialize, {
    clientInfo: { name: 'dispatch-next', version: '0.1.0' },
    protocolVersion: PROTOCOL_VERSION,
  });
  if (info.protocolVersion !== PROTOCOL_VERSION) {
    throw new AcpSessionNotCreatedError(
      'The agent negotiated an unsupported ACP protocol version'
    );
  }
  const params: NewSessionRequest = {
    cwd: options.cwd,
    mcpServers: [...(options.mcpServers ?? [])],
  };
  if (
    (options.requireLoad === true || options.sessionId !== undefined) &&
    info.agentCapabilities?.loadSession !== true
  ) {
    throw new AcpSessionNotCreatedError(
      'The ACP agent does not advertise session loading'
    );
  }
  if (options.sessionId === undefined) {
    const { sessionId } = await agent.request(
      methods.agent.session.new,
      params
    );
    return sessionId;
  }
  await agent.request(methods.agent.session.load, {
    ...params,
    sessionId: options.sessionId,
  });
  return options.sessionId;
};

const boundSession = (
  agent: ClientContext,
  id: string,
  state: { prompting: boolean }
): LocalAcpSession => ({
  id,
  prompt: async (text) => {
    if (state.prompting) {
      throw new Error('An ACP prompt is already in flight for this session');
    }
    state.prompting = true;
    try {
      return await agent.request(methods.agent.session.prompt, {
        prompt: [{ text, type: 'text' }],
        sessionId: id,
      });
    } finally {
      state.prompting = false;
    }
  },
});

const stopChild = async (
  child: Pick<ChildProcessWithoutNullStreams, 'stdin' | 'kill'>,
  exited: Promise<true>
): Promise<void> => {
  child.stdin.end();
  if (await Promise.race([exited, delay(EXIT_GRACE_MS, false)])) {
    return;
  }
  child.kill('SIGKILL');
  await Promise.race([exited, delay(EXIT_GRACE_MS)]);
};

/** Owns one subprocess, one native session, and a deadline for the complete operation. */
export const withLocalAcpSession = async <T>(
  options: AcpOptions,
  operation: (session: LocalAcpSession) => Promise<T> | T
): Promise<T> => {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  if (!isAbsolute(options.executable) || !isAbsolute(options.cwd)) {
    throw new Error(
      'ACP requires an absolute executable and working directory'
    );
  }
  if (
    !Number.isInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > 2_147_483_647
  ) {
    throw new Error('ACP requires a valid operation deadline');
  }
  const child = spawn(options.executable, options.args, {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = Promise.withResolvers<true>();
  const failed = Promise.withResolvers<never>();
  child.once('close', () => exited.resolve(true));
  child.once('error', failed.reject);
  let activeId = options.sessionId;
  const state = { prompting: false };
  const app = client({ name: 'dispatch-next' })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      const active = state.prompting && params.sessionId === activeId;
      const allow = active && options.allowToolOnce?.(params.toolCall) === true;
      const choice = params.options.find(
        (option) => option.kind === (allow ? 'allow_once' : 'reject_once')
      );
      return {
        outcome:
          active && choice !== undefined
            ? { optionId: choice.optionId, outcome: 'selected' }
            : { outcome: 'cancelled' },
      };
    })
    .onNotification(
      methods.client.session.update,
      ({ params: notification }) => {
        if (notification.sessionId === activeId) {
          options.onUpdate?.(notification);
        }
      }
    );
  const connection = app.connect(
    ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
    )
  );
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = new Error('ACP operation exceeded its deadline');
    deadline.reject(error);
    connection.close(error);
  }, deadlineMs);
  const run = async () => {
    const id = await openSession(connection.agent, options);
    activeId = id;
    return operation(boundSession(connection.agent, id, state));
  };
  try {
    return await Promise.race([run(), deadline.promise, failed.promise]);
  } finally {
    clearTimeout(timer);
    connection.close();
    await stopChild(child, exited.promise);
  }
};
