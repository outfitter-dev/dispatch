import { describe, expect, test } from 'bun:test';

import {
  discoverRexCapabilities,
  parseRexCapabilities,
  requireRexFeature,
} from '../src/runtime/rex-capabilities.js';

const rex101HelpAll = {
  block_types: [
    {
      creator: 'com.superlogical.terminal',
      methods: [
        {
          args_schema: {
            properties: {
              format: { type: 'string' },
              max_bytes: { type: 'integer' },
              trim: { type: 'boolean' },
            },
          },
          name: 'format',
        },
        { args_schema: { properties: {} }, name: 'process' },
        { args_schema: { properties: {} }, name: 'program_resume_records' },
        { args_schema: { properties: {} }, name: 'program_status' },
      ],
    },
  ],
  methods: [
    { name: 'client.inspect' },
    { name: 'client.list' },
    { name: 'client.perform' },
    { name: 'session.detach_block' },
    { name: 'session.float_block' },
    { name: 'session.new_block' },
    { name: 'session.new_layer' },
    { name: 'session.set_layer_state' },
    { name: 'session.transfer_window' },
    { name: 'target.resolve' },
  ],
};

const rex101Status = {
  api_revision: 31,
  host_id: 'host-1',
  instance_id: 'instance-101',
  rex_version: '1.0.1',
};

describe('Rex capability discovery', () => {
  test('classifies Rex 1.0.1 capabilities and gates 1.0.2-preview features cleanly', () => {
    const caps = parseRexCapabilities(
      'unix:///tmp/rex.sock',
      rex101HelpAll,
      rex101Status,
      { luaExecSession: false, sendSubmit: false }
    );

    expect(caps.instanceId).toBe('instance-101');
    expect(caps.rexVersion).toBe('1.0.1');
    expect(caps.apiRevision).toBe(31);
    expect(caps.features).toEqual({
      clientActions: true,
      detachedBlocks: true,
      floatingLayers: true,
      luaExecSession: false,
      programResumeRecords: true,
      programStatus: true,
      sendSubmit: false,
      targetResolve: true,
      terminalFormatLiveScreen: false,
      transferWindow: true,
    });
    expect(caps.hasMethod('session.transfer_window')).toBe(true);
    expect(
      caps.hasBlockMethod('com.superlogical.terminal', 'program_status')
    ).toBe(true);
    expect(
      caps.hasBlockMethodArg('com.superlogical.terminal', 'format', 'region')
    ).toBe(false);
    expect(
      requireRexFeature(caps, 'transferWindow', 'window transfer').isOk()
    ).toBe(true);
    expect(
      requireRexFeature(
        caps,
        'terminalFormatLiveScreen',
        'live-screen terminal format'
      ).isErr()
    ).toBe(true);
  });

  test('enables 1.0.2-preview capabilities when advertised by help.all and probes', () => {
    const [terminalBlock] = rex101HelpAll.block_types;
    const baseMethods = terminalBlock?.methods ?? [];
    const previewHelp = {
      ...rex101HelpAll,
      block_types: [
        {
          creator: 'com.superlogical.terminal',
          methods: [
            ...baseMethods.filter((method) => method.name !== 'format'),
            {
              args_schema: {
                properties: {
                  format: { type: 'string' },
                  region: { type: 'string' },
                },
              },
              name: 'format',
            },
          ],
        },
      ],
    };

    const caps = discoverRexCapabilities('unix:///tmp/rex-preview.sock', {
      invoke: () => ({
        help: previewHelp,
        lua_exec_session: true,
        status: {
          ...rex101Status,
          api_revision: 34,
          instance_id: 'instance-102',
          rex_version: '1.0.2-preview.2',
        },
      }),
      probeSendSubmit: () => true,
    });

    expect(caps.rexVersion).toBe('1.0.2-preview.2');
    expect(caps.features.sendSubmit).toBe(true);
    expect(caps.features.luaExecSession).toBe(true);
    expect(caps.features.terminalFormatLiveScreen).toBe(true);
    expect(
      caps.hasBlockMethodArg('com.superlogical.terminal', 'format', 'region')
    ).toBe(true);
  });
});
