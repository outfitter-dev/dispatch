#!/usr/bin/env bun

import { resolveTrailsOverlays } from '@ontrails/adapter-kit';
import { devPermitPreset, permitPreset } from '@ontrails/cli';
import { surface } from '@ontrails/commander';

import * as appModule from '../src/app.js';

const { app } = appModule;
const overlays = resolveTrailsOverlays(appModule, '../src/app.js');

await surface(app, {
  overlays,
  presets: [permitPreset(), devPermitPreset()],
});
