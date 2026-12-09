import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { createRexInvoker } from './rex-client.js';

const schemaObject = z.looseObject({
  properties: z.record(z.string(), z.unknown()).optional(),
});

const helpMethodSchema = z.looseObject({
  input_schema: schemaObject.nullish(),
  name: z.string().min(1),
  output_schema: schemaObject.nullish(),
});

const helpBlockMethodSchema = z.looseObject({
  args_schema: schemaObject.nullish(),
  name: z.string().min(1),
  output_schema: schemaObject.nullish(),
});

const helpBlockTypeSchema = z.looseObject({
  creator: z.string().min(1),
  methods: z.array(helpBlockMethodSchema).nullish(),
});

export const rexHelpAllSchema = z.looseObject({
  block_types: z.array(helpBlockTypeSchema).nullish(),
  methods: z.array(helpMethodSchema).nullish(),
});

export const rexServerStatusSchema = z.looseObject({
  api_revision: z.number().int().nonnegative().nullish(),
  host_id: z.string().min(1).nullish(),
  instance_id: z.string().min(1),
  rex_version: z.string().min(1).nullish(),
});

const capabilityProbeScript = `
  local status, status_err = rex.call("server.status")
  if status_err then error(tostring(status_err)) end
  local help, help_err = rex.call("help.all")
  if help_err then error(tostring(help_err)) end
  local lua_exec_session = type(rex.exec) == "table" and type(rex.exec.session) == "function"
  return {
    help = help,
    lua_exec_session = lua_exec_session,
    status = status,
  }
`;

const probeResponseSchema = z.object({
  help: rexHelpAllSchema,
  lua_exec_session: z.boolean(),
  status: rexServerStatusSchema,
});

const liveScreenArgNames = new Set([
  'range',
  'region',
  'scope',
  'screen',
  'up_to_cursor',
]);

export type RexFeatureFlags = Readonly<{
  clientActions: boolean;
  detachedBlocks: boolean;
  floatingLayers: boolean;
  luaExecSession: boolean;
  programResumeRecords: boolean;
  programStatus: boolean;
  sendSubmit: boolean;
  targetResolve: boolean;
  terminalFormatLiveScreen: boolean;
  transferWindow: boolean;
}>;

export type RexCapabilities = Readonly<{
  apiRevision: number | null;
  blockMethods: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  features: RexFeatureFlags;
  hasBlockMethod: (creator: string, method: string) => boolean;
  hasBlockMethodArg: (
    creator: string,
    method: string,
    argName: string
  ) => boolean;
  hasMethod: (method: string) => boolean;
  hostId: string | null;
  instanceId: string;
  methods: ReadonlySet<string>;
  rexVersion: string | null;
  server: string;
}>;

export type RexCapabilityProbes = Readonly<{
  luaExecSession?: boolean;
  sendSubmit?: boolean;
}>;

const parseBlockMethods = (
  blockTypes: z.infer<typeof rexHelpAllSchema>['block_types']
): Map<string, Map<string, Set<string>>> => {
  const creators = new Map<string, Map<string, Set<string>>>();
  for (const blockType of blockTypes ?? []) {
    const methods =
      creators.get(blockType.creator) ?? new Map<string, Set<string>>();
    for (const method of blockType.methods ?? []) {
      const properties = Object.keys(method.args_schema?.properties ?? {});
      const existing = methods.get(method.name) ?? new Set<string>();
      for (const property of properties) {
        existing.add(property);
      }
      methods.set(method.name, existing);
    }
    creators.set(blockType.creator, methods);
  }
  return creators;
};

export const parseRexCapabilities = (
  server: string,
  rawHelpAll: unknown,
  rawStatus: unknown,
  probes: RexCapabilityProbes = {}
): RexCapabilities => {
  const help = rexHelpAllSchema.parse(rawHelpAll);
  const status = rexServerStatusSchema.parse(rawStatus);
  const methods = new Set((help.methods ?? []).map((method) => method.name));
  const blockMethods = parseBlockMethods(help.block_types);

  const hasMethod = (method: string): boolean => methods.has(method);
  const hasBlockMethod = (creator: string, method: string): boolean =>
    blockMethods.get(creator)?.has(method) ?? false;
  const hasBlockMethodArg = (
    creator: string,
    method: string,
    argName: string
  ): boolean => blockMethods.get(creator)?.get(method)?.has(argName) ?? false;

  const formatArgs = blockMethods
    .get('com.superlogical.terminal')
    ?.get('format');
  const terminalFormatLiveScreen =
    formatArgs !== undefined &&
    [...liveScreenArgNames].some((arg) => formatArgs.has(arg));

  const features: RexFeatureFlags = {
    clientActions:
      hasMethod('client.list') &&
      hasMethod('client.inspect') &&
      hasMethod('client.perform'),
    detachedBlocks:
      hasMethod('session.new_block') && hasMethod('session.detach_block'),
    floatingLayers:
      hasMethod('session.new_layer') &&
      hasMethod('session.set_layer_state') &&
      hasMethod('session.float_block'),
    luaExecSession: probes.luaExecSession ?? false,
    programResumeRecords: hasBlockMethod(
      'com.superlogical.terminal',
      'program_resume_records'
    ),
    programStatus: hasBlockMethod(
      'com.superlogical.terminal',
      'program_status'
    ),
    sendSubmit: probes.sendSubmit ?? false,
    targetResolve: hasMethod('target.resolve'),
    terminalFormatLiveScreen,
    transferWindow: hasMethod('session.transfer_window'),
  };

  return {
    apiRevision: status.api_revision ?? null,
    blockMethods,
    features,
    hasBlockMethod,
    hasBlockMethodArg,
    hasMethod,
    hostId: status.host_id ?? null,
    instanceId: status.instance_id,
    methods,
    rexVersion: status.rex_version ?? null,
    server,
  };
};

export const probeRexSendSubmitSupport = (
  executable: string | null = Bun.which('rex')
): boolean => {
  if (executable === null) {
    return false;
  }
  const result = Bun.spawnSync([executable, 'send', '--help'], {
    maxBuffer: 65_536,
    stderr: 'pipe',
    stdout: 'pipe',
    timeout: 2000,
  });
  if (!result.success) {
    return false;
  }
  return /(?:^|\s)--submit(?:\s|,|=|$)/m.test(result.stdout.toString());
};

export const discoverRexCapabilities = (
  server: string,
  options: Readonly<{
    invoke?: (args: string[]) => unknown;
    probeSendSubmit?: () => boolean;
  }> = {}
): RexCapabilities => {
  const invoke = options.invoke ?? createRexInvoker(server);
  const raw = invoke(['do', '-e', capabilityProbeScript, '--json']);
  const parsed = probeResponseSchema.parse(raw);
  const sendSubmit =
    options.probeSendSubmit === undefined
      ? probeRexSendSubmitSupport()
      : options.probeSendSubmit();
  return parseRexCapabilities(server, parsed.help, parsed.status, {
    luaExecSession: parsed.lua_exec_session,
    sendSubmit,
  });
};

export const requireRexFeature = (
  capabilities: RexCapabilities,
  feature: keyof RexFeatureFlags,
  description: string
): Trails.Result<void, Trails.TrailsError> => {
  if (capabilities.features[feature]) {
    return Trails.Result.ok();
  }
  return Trails.Result.err(
    new Trails.ConflictError(
      `Rex server ${capabilities.server} does not support ${description} (feature: ${feature})`
    )
  );
};
