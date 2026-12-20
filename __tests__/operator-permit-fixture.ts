import { localOperatorPermit } from '../src/permits.js';

/** The permit local surfaces grant an operator, for tests that call trails directly. */
export const operatorPermit = localOperatorPermit('dispatch-test');
