import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NotFoundError, ValidationError } from '@ontrails/core';

import { buildCodexStartTrailInput, parseNewArgs } from '../src/cli/new.js';
import {
  applyRoleTemplate,
  MAX_OPENING_PROMPT_LENGTH,
  readRoleTemplate,
} from '../src/runtime/role-templates.js';
import { runtimeAgentStart } from '../src/trails/codex-start.js';

const HOST_ID = 'ho_0123456789abcdefghjkmnpqrs';

const REVIEWER = `---
description: Reads a branch and reports findings
args: [--model, gpt-5, --sandbox, read-only]
mode: oneshot
placement: window
readinessTimeoutMs: 9000
---

You review code. Change nothing.
`;

let root = '';
let env: Record<string, string | undefined> = {};

const write = (file: string, text: string): void => {
  writeFileSync(join(root, 'dispatch', 'templates', file), text);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dispatch-role-'));
  mkdirSync(join(root, 'dispatch', 'templates'), { recursive: true });
  env = {
    ...process.env,
    DISPATCH_NO_UPDATE_CHECK: '1',
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
  };
  write('reviewer.md', REVIEWER);
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

const refusal = (role: string): Error => {
  const read = readRoleTemplate(role, env);
  if (read.isOk()) {
    throw new Error(`${role} was accepted`);
  }
  return read.error;
};

describe('reading a role template', () => {
  test('separates the settings from the instructions', () => {
    expect(readRoleTemplate('reviewer', env).unwrap()).toEqual({
      instructions: 'You review code. Change nothing.',
      settings: {
        args: ['--model', 'gpt-5', '--sandbox', 'read-only'],
        description: 'Reads a branch and reports findings',
        mode: 'oneshot',
        placement: 'window',
        readinessTimeoutMs: 9000,
      },
    });
  });

  test('takes a file without settings as instructions only', () => {
    write('plain.md', 'Say hello.\n\n---\n\nThen stop.\n');
    write('empty-settings.md', '---\r\n---\r\nSay hello.\r\n');
    expect(readRoleTemplate('plain', env).unwrap()).toEqual({
      instructions: 'Say hello.\n\n---\n\nThen stop.',
      settings: {},
    });
    expect(readRoleTemplate('empty-settings', env).unwrap()).toEqual({
      instructions: 'Say hello.',
      settings: {},
    });
  });

  test.each([
    ['an unknown setting', '---\nsubmit: enter\n---\nHi', 'submit'],
    ['settings that do not end', '---\nmode: oneshot\nHi', 'no closing ---'],
    ['settings that are not YAML', '---\nargs: [\n---\nHi', 'is invalid'],
    [
      'a prompt in args',
      '---\nargs: [do this]\n---\nHi',
      'start with an option',
    ],
    ['an end of options', '---\nargs: [-m, x, --]\n---\nHi', 'not contain --'],
    ['a long file', 'x'.repeat(MAX_OPENING_PROMPT_LENGTH + 1), 'at most'],
  ])('refuses %s', (_, text, reason) => {
    write('bad.md', text);
    const error = refusal('bad');
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toContain('bad');
    expect(error.message).toContain(reason);
  });

  test('names the roles the host has when one is missing', () => {
    write('builder.md', 'Build it.');
    write('Not A Role.md', 'Ignored.');
    const error = refusal('tester');
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.message).toContain('It has builder, reviewer');

    rmSync(join(root, 'dispatch', 'templates'), { recursive: true });
    expect(refusal('tester').message).toContain('holds none');
  });

  test('never reads outside the templates directory', () => {
    writeFileSync(join(root, 'dispatch', 'secret.md'), 'secret');
    for (const role of ['../secret', '/etc/passwd', 'Reviewer', '', '.']) {
      expect(refusal(role)).toBeInstanceOf(ValidationError);
    }
  });
});

describe('starting in a role', () => {
  test('puts the instructions before the task and fills in what is open', () => {
    const start = applyRoleTemplate(
      { initialPrompt: 'Review main.' },
      'reviewer',
      env
    ).unwrap();
    expect(start).toEqual({
      codexArgs: ['--model', 'gpt-5', '--sandbox', 'read-only'],
      initialPrompt: 'You review code. Change nothing.\n\nReview main.',
      mode: 'oneshot',
      placement: 'window',
      readinessTimeoutMs: 9000,
    });
  });

  test('keeps what the caller set', () => {
    const asked = {
      mode: 'interactive',
      placement: 'detached',
      readinessTimeoutMs: 500,
    } as const;
    expect(applyRoleTemplate(asked, 'reviewer', env).unwrap()).toMatchObject(
      asked
    );
  });

  test('changes nothing without a role', () => {
    const asked = { initialPrompt: 'Review main.' };
    expect(applyRoleTemplate(asked, undefined, env).unwrap()).toEqual(asked);
  });

  test('refuses an opening prompt that is too long together', () => {
    const start = applyRoleTemplate(
      { initialPrompt: 'x'.repeat(MAX_OPENING_PROMPT_LENGTH) },
      'reviewer',
      env
    );
    expect(start.isErr() && start.error.message).toContain('are longer than');
  });

  test('the start trail refuses a name that is a path', () => {
    const input = {
      confirm: true,
      cwd: '/tmp',
      hostId: HOST_ID,
      idempotencyKey: 'role-1',
      operatorReference: 'test:role',
    };
    const accepts = (template: string) =>
      runtimeAgentStart.input.safeParse({ ...input, template }).success;
    expect(accepts('reviewer')).toBe(true);
    expect(accepts('../reviewer')).toBe(false);
  });
});

describe('dispatch new codex --template', () => {
  const inputFor = (...args: string[]) => {
    const parsed = parseNewArgs(['codex', ...args], '/tmp', {
      quick: { mode: 'oneshot' },
    });
    if (!('provider' in parsed)) {
      throw new Error(JSON.stringify(parsed));
    }
    return buildCodexStartTrailInput(parsed, HOST_ID);
  };

  const preview = (...args: string[]) => {
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, '../bin/cli.ts'),
        'new',
        'codex',
        '--dry-run',
        ...args,
      ],
      { env }
    );
    return {
      exitCode: run.exitCode,
      stderr: run.stderr.toString(),
      stdout: run.stdout.toString(),
    };
  };

  test('leaves the mode and placement to the role unless they were chosen', () => {
    const open = inputFor('--template', 'reviewer');
    expect(open).toMatchObject({ template: 'reviewer' });
    expect(open).not.toHaveProperty('mode');
    expect(open).not.toHaveProperty('placement');

    expect(
      inputFor('--template', 'reviewer', '--detached', '--preset', 'quick')
    ).toMatchObject({ mode: 'oneshot', placement: 'detached' });
    expect(inputFor()).toMatchObject({
      mode: 'interactive',
      placement: 'detached',
    });
  });

  test('a preview shows the start in its role', () => {
    const shown = preview('--template', 'reviewer', '--text', 'Review main.');
    expect(shown.exitCode).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      codexArgs: ['--model', 'gpt-5', '--sandbox', 'read-only'],
      initialPrompt: 'You review code. Change nothing.\n\nReview main.',
      mode: 'oneshot',
      placement: 'window',
      template: 'reviewer',
    });
  });

  test('refuses a missing role, --no-send and Claude', () => {
    const absent = preview('--template', 'tester');
    expect(absent.exitCode).toBe(1);
    expect(absent.stderr).toContain('It has reviewer');

    const silent = preview('--template', 'reviewer', '--no-send');
    expect(silent.exitCode).toBe(1);
    expect(silent.stderr).toContain('--no-send');

    expect(
      parseNewArgs(['claude', '--template', 'reviewer'], '/tmp')
    ).toHaveProperty('error');
  });
});
