import { registeredHookEvents } from './legend.js';
import type { HookProvider } from './legend.js';

export type { HookProvider };
export { registeredHookEvents };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const shellQuote = (value: string): string => {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", `'"'"'`)}'`;
};

export const hookCommandPrefix = (wrapperPath: string): string =>
  `/bin/sh ${shellQuote(wrapperPath)} `;

const HOOK_COMMAND_SUFFIX = ' >/dev/null 2>&1 || :';

export const hookCommand = (input: {
  bundlePath: string;
  provider: HookProvider;
  runtimePath: string;
  timeoutPath: string;
  wrapperPath: string;
}): string =>
  `${[
    '/bin/sh',
    input.wrapperPath,
    input.runtimePath,
    input.bundlePath,
    input.provider,
    input.timeoutPath,
  ]
    .map(shellQuote)
    .join(' ')}${HOOK_COMMAND_SUFFIX}`;

export interface InstalledHookPaths {
  readonly bundlePath: string;
  readonly runtimePath: string;
  readonly timeoutPath: string;
  readonly wrapperPath: string;
}

/** Reads back the paths in a command that `hookCommand` wrote. */
export const parseHookCommand = (
  command: string
): InstalledHookPaths | null => {
  if (!command.endsWith(HOOK_COMMAND_SUFFIX)) {
    return null;
  }
  const words = command
    .slice(0, -HOOK_COMMAND_SUFFIX.length)
    .match(/(?:'[^']*'|"[^"]*"|[^\s'"])+/g)
    ?.map((word) =>
      word.replaceAll(
        /'([^']*)'|"([^"]*)"/g,
        (_match, single: string | undefined, double: string | undefined) =>
          single ?? double ?? ''
      )
    );
  if (words?.length !== 6) {
    return null;
  }
  const [shell, wrapperPath, runtimePath, bundlePath, , timeoutPath] = words;
  return shell === '/bin/sh' &&
    wrapperPath !== undefined &&
    runtimePath !== undefined &&
    bundlePath !== undefined &&
    timeoutPath !== undefined
    ? { bundlePath, runtimePath, timeoutPath, wrapperPath }
    : null;
};

const validateHooks = (
  hooks: Record<string, unknown>,
  configPath: string
): void => {
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      throw new TypeError(`${configPath}: hooks.${event} must be an array`);
    }
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks)) {
        throw new Error(
          `${configPath}: hooks.${event} contains an invalid group`
        );
      }
      for (const handler of group.hooks) {
        if (!isObject(handler)) {
          throw new Error(
            `${configPath}: hooks.${event} contains an invalid handler`
          );
        }
      }
    }
  }
};

export const parseSettings = (
  contents: Uint8Array | null,
  configPath: string
): Record<string, unknown> => {
  if (contents === null) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(contents));
  } catch {
    throw new Error(`${configPath}: configuration is not valid JSON`);
  }
  if (!isObject(parsed)) {
    throw new Error(`${configPath}: configuration must be a JSON object`);
  }
  const { hooks } = parsed;
  if (hooks !== undefined) {
    if (!isObject(hooks)) {
      throw new Error(`${configPath}: hooks must be a JSON object`);
    }
    validateHooks(hooks, configPath);
  }
  return parsed;
};

/** Every distinct hook-capture command in one provider's settings. */
export const findHookCaptureCommands = (
  contents: Uint8Array,
  configPath: string
): string[] => {
  const { hooks } = parseSettings(contents, configPath);
  const commands = new Set<string>();
  for (const groups of Object.values(isObject(hooks) ? hooks : {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const handler of group.hooks) {
        if (
          typeof handler.command === 'string' &&
          handler.command.includes('hook-capture')
        ) {
          commands.add(handler.command);
        }
      }
    }
  }
  return [...commands];
};

const createHandler = (command: string, event: string) => {
  const handler: Record<string, unknown> = {
    command,
    statusMessage: 'Dispatch Next metadata capture',
    timeout: 2,
    type: 'command',
  };
  if (event !== 'SessionEnd') {
    handler.async = true;
  }
  return handler;
};

const isOwnedHandler = (handler: unknown, prefix: string): boolean =>
  isObject(handler) &&
  typeof handler.command === 'string' &&
  handler.command.startsWith(prefix);

const pruneRetiredEvent = (
  groups: unknown[],
  event: string,
  prefix: string
): boolean => {
  let removedFromEvent = false;
  for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
    const group = groups[groupIndex];
    if (!isObject(group) || !Array.isArray(group.hooks)) {
      throw new Error(`validated hooks.${event} unexpectedly changed shape`);
    }
    let removedFromGroup = false;
    for (
      let handlerIndex = group.hooks.length - 1;
      handlerIndex >= 0;
      handlerIndex -= 1
    ) {
      if (isOwnedHandler(group.hooks[handlerIndex], prefix)) {
        group.hooks.splice(handlerIndex, 1);
        removedFromGroup = true;
        removedFromEvent = true;
      }
    }
    if (removedFromGroup && group.hooks.length === 0) {
      groups.splice(groupIndex, 1);
    }
  }
  return removedFromEvent;
};

// Reconcile retired Dispatch-owned handlers on upgrade (for example legacy
// Codex SessionEnd/Interrupt entries omitted from the pinned legend) without
// touching unrelated handlers or their trust positions.
const pruneRetiredHandlers = (
  hooks: Record<string, unknown>,
  registeredSet: ReadonlySet<string>,
  prefix: string
): void => {
  for (const event of Object.keys(hooks)) {
    if (registeredSet.has(event)) {
      continue;
    }
    const groups = hooks[event];
    if (!Array.isArray(groups)) {
      throw new TypeError(
        `validated hooks.${event} unexpectedly changed shape`
      );
    }
    if (pruneRetiredEvent(groups, event, prefix) && groups.length === 0) {
      Reflect.deleteProperty(hooks, event);
    }
  }
};

export const mergeHookSettings = (input: {
  bundlePath: string;
  provider: HookProvider;
  runtimePath: string;
  settings: Record<string, unknown>;
  timeoutPath: string;
  wrapperPath: string;
}): { addedEvents: string[]; command: string } => {
  let { hooks } = input.settings;
  if (hooks === undefined) {
    hooks = {};
    input.settings.hooks = hooks;
  }
  if (!isObject(hooks)) {
    throw new Error('validated hooks unexpectedly changed shape');
  }

  const command = hookCommand(input);
  const prefix = hookCommandPrefix(input.wrapperPath);
  const addedEvents: string[] = [];
  const registered = registeredHookEvents(input.provider);

  pruneRetiredHandlers(hooks, new Set<string>(registered), prefix);

  for (const event of registered) {
    let groups = hooks[event];
    if (groups === undefined) {
      groups = [];
      hooks[event] = groups;
    }
    if (!Array.isArray(groups)) {
      throw new TypeError(
        `validated hooks.${event} unexpectedly changed shape`
      );
    }

    let replacementMade = false;
    for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
      const group = groups[groupIndex];
      if (!isObject(group) || !Array.isArray(group.hooks)) {
        throw new Error(`validated hooks.${event} unexpectedly changed shape`);
      }
      for (
        let handlerIndex = group.hooks.length - 1;
        handlerIndex >= 0;
        handlerIndex -= 1
      ) {
        const handler = group.hooks[handlerIndex];
        if (
          isObject(handler) &&
          typeof handler.command === 'string' &&
          handler.command.startsWith(prefix)
        ) {
          if (replacementMade) {
            group.hooks.splice(handlerIndex, 1);
          } else {
            group.hooks[handlerIndex] = createHandler(command, event);
            replacementMade = true;
          }
        }
      }
    }

    if (!replacementMade) {
      groups.push({ hooks: [createHandler(command, event)] });
      addedEvents.push(event);
    }
  }
  return { addedEvents, command };
};
