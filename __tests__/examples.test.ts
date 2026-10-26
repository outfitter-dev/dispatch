import { testAllEstablished } from '@ontrails/testing/established';

import { app } from '../src/app.js';

// oxlint-disable-next-line require-hook -- Trails registers the generated contract tests.
testAllEstablished(app);
