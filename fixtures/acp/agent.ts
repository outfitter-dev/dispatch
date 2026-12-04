import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode, log = ''] = Bun.argv.slice(2);
writeFileSync(`${log}.pid`, String(process.pid));
const sessionId = 'acp-fixture-session';
const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

let pendingPrompt: number | undefined;
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const request = JSON.parse(line);
  if (request.id === undefined) {
    continue;
  }
  if (request.id === 'permission') {
    appendFileSync(
      log,
      `permission/${request.result?.outcome?.optionId ?? request.result?.outcome?.outcome}\n`
    );
    send({ id: pendingPrompt, result: { stopReason: 'end_turn' } });
    continue;
  }
  appendFileSync(log, `${request.method}\n`);
  const respond = (result: object) => send({ id: request.id, result });
  switch (request.method) {
    case 'initialize': {
      respond({
        agentCapabilities: { loadSession: mode !== 'no-load' },
        protocolVersion: mode === 'version-mismatch' ? 2 : 1,
      });
      break;
    }
    case 'session/new': {
      respond({ sessionId });
      break;
    }
    case 'session/load': {
      if (request.params.sessionId !== sessionId) {
        process.exit(3);
      }
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            content: { text: 'replayed', type: 'text' },
            sessionUpdate: 'agent_message_chunk',
          },
        },
      });
      respond({});
      break;
    }
    case 'session/prompt': {
      if (mode === 'disconnect') {
        process.exit(2);
      }
      if (mode === 'permission' || mode === 'permission-reject') {
        pendingPrompt = request.id;
        send({
          id: 'permission',
          method: 'session/request_permission',
          params: {
            options: [
              { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
              ...(mode === 'permission-reject'
                ? [{ kind: 'reject_once', name: 'Reject', optionId: 'reject' }]
                : []),
            ],
            sessionId,
            toolCall: { toolCallId: 'test-tool' },
          },
        });
        continue;
      }
      if (mode === 'stall') {
        continue;
      }
      for (const id of ['unrelated', sessionId]) {
        send({
          method: 'session/update',
          params: {
            sessionId: id,
            update: {
              content: { text: 'reply', type: 'text' },
              sessionUpdate: 'agent_message_chunk',
            },
          },
        });
      }
      respond({ stopReason: 'end_turn' });
      break;
    }
    default: {
      process.exit(4);
    }
  }
}
