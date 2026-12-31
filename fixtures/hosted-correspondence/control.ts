import {
  directoryEntrySchema,
  directorySnapshotSchema,
} from '../../src/hosted/directory.js';
import { hostGatewayOrigin } from '../../src/hosted/host-gateway.js';
import { createStationControl } from '../../src/hosted/station-control.js';
import {
  openPrivateDatabase,
  openStationIdentity,
  readConfiguration,
} from './configuration.js';

const main = async () => {
  const [command, ...extra] = process.argv.slice(2);
  if (
    !command ||
    !['enroll', 'enable', 'disable', 'status', 'preview'].includes(command) ||
    extra.length
  ) {
    throw new Error('invalid_command');
  }
  const config = readConfiguration();
  // Inspection and offline disable must remain available to older stations.
  if (command === 'preview' || command === 'enroll' || command === 'enable') {
    hostGatewayOrigin(config.host.gatewayOrigin, config.host.host.hostId);
  }
  if (command === 'preview') {
    console.log(
      JSON.stringify({
        directoryEntryFields: Object.keys(directoryEntrySchema.shape),
        directoryFields: Object.keys(directorySnapshotSchema.shape),
        observer: 'configuration',
        senderMappings: config.host.senderMappings.length,
      })
    );
    return;
  }
  if (command === 'enroll') {
    const identity = openStationIdentity(config.identityPath);
    try {
      if (!identity.hasHost(config.host.host.hostId)) {
        throw new Error('host_unavailable');
      }
      const external = openPrivateDatabase(config.controlPath, true);
      try {
        const station = createStationControl(external, config.host);
        await station.enroll(identity.databaseConnection());
        console.log(JSON.stringify(station.status()));
      } finally {
        external.close();
      }
    } finally {
      identity.close();
    }
    return;
  }
  const db = openPrivateDatabase(config.controlPath);
  try {
    const control = createStationControl(db, config.host);
    if (command === 'enable') {
      control.enable();
    } else if (command === 'disable') {
      control.disable();
    }
    const status = control.status();
    if (status.ingress === 'unavailable') {
      throw new Error('invalid_control');
    }
    console.log(JSON.stringify(status));
  } finally {
    db.close();
  }
};
try {
  await main();
} catch {
  console.error(
    'Station control refused. Check the command, private configuration, enrollment and checkpoint.'
  );
  process.exitCode = 1;
}
