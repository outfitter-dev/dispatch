/**
 * The options of `codex` that take a value, with their short names. Codex
 * reads what follows any other option as a prompt or a subcommand.
 */
const VALUE_OPTIONS = new Map([
  ['--add-dir', undefined],
  ['--ask-for-approval', '-a'],
  ['--config', '-c'],
  ['--disable', undefined],
  ['--enable', undefined],
  ['--image', '-i'],
  ['--local-provider', undefined],
  ['--model', '-m'],
  ['--profile', '-p'],
  ['--sandbox', '-s'],
]);

/** The options that move a worker away from where its caller put it. */
const PLACE_OPTIONS = new Set([
  '--cd',
  '--cloud',
  '--env',
  '--remote',
  '--worktree',
  '-C',
]);

/** Dispatch sets this one itself, and Codex refuses it twice. */
const OWN_OPTION = '--no-alt-screen';

const LONG_NAMES = new Map(
  [...VALUE_OPTIONS].flatMap(([long, short]) =>
    short === undefined ? [] : [[short, long] as const]
  )
);

/** Splits `--name=value`, `-nvalue` and `-n=value` as Codex does. */
const splitOption = (
  argument: string
): Readonly<{ name: string; value?: string }> => {
  if (!argument.startsWith('--')) {
    const name = argument.slice(0, 2);
    const value = argument.slice(2).replace(/^=/, '');
    return argument.length > 2 ? { name, value } : { name };
  }
  const equals = argument.indexOf('=');
  return equals === -1
    ? { name: argument }
    : { name: argument.slice(0, equals), value: argument.slice(equals + 1) };
};

/** Whether `key=value` can change the server entry that Dispatch sets. */
const changesDispatchServer = (override: string): boolean => {
  const [key = ''] = override.split('=', 1);
  const [table, server] = key
    .split('.')
    .map((segment) => segment.trim().replaceAll(/^["']|["']$/g, ''));
  return (
    table === 'mcp_servers' &&
    (server === undefined || server === 'dispatch_next')
  );
};

/** Says why a role may not start `codex` with these arguments, if it may not. */
export const refuseRoleArgs = (args: readonly string[]): string | undefined => {
  for (let at = 0; at < args.length; at += 1) {
    const argument = args[at] ?? '';
    if (!argument.startsWith('-') || argument === '-' || argument === '--') {
      return `must hold options and their values only, such as --model gpt-5; ${JSON.stringify(argument)} is neither`;
    }
    const option = splitOption(argument);
    if (PLACE_OPTIONS.has(option.name)) {
      return `must not hold ${option.name}, because the caller decides where a worker runs`;
    }
    if (option.name === OWN_OPTION) {
      return `must not hold ${OWN_OPTION}, which Dispatch sets`;
    }
    const name = LONG_NAMES.get(option.name) ?? option.name;
    let { value } = option;
    if (value === undefined && VALUE_OPTIONS.has(name)) {
      at += 1;
      value = args[at];
      if (value === undefined || value.startsWith('-')) {
        return `must give ${option.name} a value`;
      }
    }
    // Codex takes every file that follows this option.
    if (name === '--image') {
      while (args[at + 1]?.startsWith('-') === false) {
        at += 1;
      }
    }
    if (
      name === '--config' &&
      value !== undefined &&
      changesDispatchServer(value)
    ) {
      return 'must not change the dispatch_next server, which Dispatch sets';
    }
  }
  return undefined;
};
