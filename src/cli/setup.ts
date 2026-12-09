import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { ensureServerConfig } from './config.js';

export const LAUNCHD_LABEL = 'dev.outfitter.dispatch.server';

export const renderAmberSnippet = (): string =>
  [
    '-- Add inside amber.setup({ plugins = { ... } }) in ~/.config/rex/init.lua:',
    '{ "outfitter-dev/dispatch", main = "dispatch", opts = {} }',
    '',
    '-- Then run:',
    '--   amber install',
  ].join('\n');

const escapeXml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

export const renderLaunchdPlist = (options: {
  dispatchBin: string;
  homeDirectory: string;
  logPath: string;
}): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(LAUNCHD_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(options.dispatchBin)}</string>`,
    '    <string>server</string>',
    '    <string>start</string>',
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(options.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(options.logPath)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOME</key>',
    `    <string>${escapeXml(options.homeDirectory)}</string>`,
    '    <key>PATH</key>',
    '    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');

const printSetupUsage = (): void => {
  process.stdout.write(
    `${[
      'Usage: dispatch setup <target> [options]',
      '',
      'Targets:',
      '  codex    Install Dispatch hook capture for Codex (and Claude) via install-hooks',
      '  claude   Configure Claude Code MCP channel entry (see --scope, --dry-run)',
      '  rex      Print the Amber plugin spec and verify rex/amber availability',
      '  service  Generate or install a macOS launchd LaunchAgent for `dispatch server start`',
      '',
      'Options:',
      '  --install   Actually write the LaunchAgent plist (service target only)',
      '  --dry-run   Preview changes without writing files',
      '  --json      Output machine-readable JSON',
      '  -h, --help  Show this help',
    ].join('\n')}\n`
  );
};

const runSetupRex = (json: boolean): number => {
  const amberPath = Bun.which('amber');
  const rexPath = Bun.which('rex');
  const snippet = renderAmberSnippet();
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ amberPath, rexPath, snippet })}\n`
    );
    return 0;
  }
  process.stdout.write(`${snippet}\n`);
  if (amberPath === null) {
    process.stdout.write(
      '\nNote: `amber` was not found on PATH. Install Amber (`brew install amber-rex`) or load `rex/lua/dispatch/init.lua` manually.\n'
    );
  }
  return 0;
};

const runSetupCodex = (
  dryRun: boolean,
  json: boolean,
  env: NodeJS.ProcessEnv
): number => {
  const scriptPath = join(
    dirname(import.meta.dir),
    '..',
    'bin',
    'install-hooks.ts'
  );
  if (dryRun) {
    const payload = { dryRun: true, scriptPath, target: 'codex' };
    process.stdout.write(
      json
        ? `${JSON.stringify(payload)}\n`
        : `Would run hook installer: ${process.execPath} ${scriptPath}\n`
    );
    return 0;
  }
  const result = Bun.spawnSync([process.execPath, scriptPath], {
    env: { ...env },
    stderr: 'inherit',
    stdin: 'inherit',
    stdout: 'inherit',
  });
  return result.exitCode;
};

const runSetupService = (
  rest: readonly string[],
  dryRun: boolean,
  json: boolean,
  env: NodeJS.ProcessEnv
): number => {
  const home = homedir();
  const dispatchBin =
    Bun.which('dispatch') ?? join(home, '.local/bin/dispatch');
  const logPath = join(home, '.local/state/dispatch/server.log');
  const plistPath = join(
    home,
    'Library/LaunchAgents',
    `${LAUNCHD_LABEL}.plist`
  );
  const plist = renderLaunchdPlist({
    dispatchBin,
    homeDirectory: home,
    logPath,
  });
  if (rest.includes('--install') && !dryRun) {
    const cfg = ensureServerConfig(env);
    if (cfg.isErr()) {
      process.stderr.write(`${cfg.error.message}\n`);
      return 1;
    }
    mkdirSync(dirname(logPath), { mode: 0o700, recursive: true });
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, plist, { encoding: 'utf-8', mode: 0o644 });
    chmodSync(plistPath, 0o644);
    process.stdout.write(
      json
        ? `${JSON.stringify({ installed: true, label: LAUNCHD_LABEL, plistPath })}\n`
        : `Wrote LaunchAgent to ${plistPath}\nLoad with: launchctl load -w ${plistPath}\n`
    );
    return 0;
  }
  process.stdout.write(
    json
      ? `${JSON.stringify({
          dryRun,
          installed: false,
          label: LAUNCHD_LABEL,
          plist,
          plistPath,
        })}\n`
      : `# Target path: ${plistPath}\n# Pass --install to write this LaunchAgent.\n\n${plist}`
  );
  return 0;
};

const runSetupClaude = (dryRun: boolean, json: boolean): number => {
  const configSnippet = {
    mcpServers: {
      'dispatch-channel': {
        args: ['channel'],
        command: 'dispatch',
      },
    },
  };
  process.stdout.write(
    json
      ? `${JSON.stringify({ configSnippet, dryRun, target: 'claude' })}\n`
      : `Add to .mcp.json:\n${JSON.stringify(configSnippet, null, 2)}\n`
  );
  return 0;
};

export const runSetupCommand = (
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): number => {
  const [target, ...rest] = args;
  if (target === undefined || args.includes('-h') || args.includes('--help')) {
    printSetupUsage();
    return 0;
  }
  const dryRun = rest.includes('--dry-run');
  const json = rest.includes('--json');
  if (target === 'rex') {
    return runSetupRex(json);
  }
  if (target === 'codex') {
    return runSetupCodex(dryRun, json, env);
  }
  if (target === 'service') {
    return runSetupService(rest, dryRun, json, env);
  }
  if (target === 'claude') {
    return runSetupClaude(dryRun, json);
  }
  if (!existsSync(target)) {
    process.stderr.write(`Unknown setup target "${target}".\n`);
    printSetupUsage();
  }
  return 1;
};
