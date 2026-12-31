import { startConfiguredCorrespondenceHost } from '../../src/hosted/configured-host.js';
import { createStationControl } from '../../src/hosted/station-control.js';
import {
  openPrivateDatabase,
  openStationIdentity,
  readConfiguration,
  takeHostToken,
} from './configuration.js';

const main = async () => {
  const configuration = readConfiguration();
  const control = openPrivateDatabase(configuration.controlPath);
  try {
    if (
      createStationControl(control, configuration.host).status().ingress !==
      'enabled'
    ) {
      throw new Error('ingress_disabled');
    }
    const token = takeHostToken();
    if (!token) {
      throw new Error('host_credential_required');
    }
    const identity = openStationIdentity(configuration.identityPath);
    try {
      const controller = new AbortController();
      const shutdown = Promise.withResolvers<null>();
      const stop = () => {
        controller.abort();
        shutdown.resolve(null);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      const host = await startConfiguredCorrespondenceHost({
        configuration: configuration.host,
        control,
        identity,
        replay: process.env.DISPATCH_HOSTED_REPLAY === '1',
        signal: controller.signal,
        token,
      });
      console.log(JSON.stringify(host.status()));
      await shutdown.promise;
      await host.stop();
    } finally {
      identity.close();
    }
  } finally {
    control.close();
  }
};

try {
  await main();
} catch (error) {
  const reason =
    error instanceof Error &&
    [
      'ingress_disabled',
      'host_credential_required',
      'continuity_unavailable',
      'host_already_running',
    ].includes(error.message)
      ? error.message
      : 'station_unavailable';
  console.error(JSON.stringify({ reason, state: 'held' }));
  process.exitCode = 1;
}
