export type HookProvider = 'claude' | 'codex';

const commonEvents = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
] as const;

const providerEvents: Readonly<Record<HookProvider, readonly string[]>> = {
  claude: [
    ...commonEvents,
    'PostToolUseFailure',
    'StopFailure',
    'Notification',
  ],
  codex: [...commonEvents, 'Interrupt'],
};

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
    .join(' ')} >/dev/null 2>&1 || :`;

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

  for (const event of providerEvents[input.provider]) {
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
