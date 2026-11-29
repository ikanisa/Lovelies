import {startHarness as start} from './runtime-harness.mjs';
export * from './runtime-harness.mjs';

export function startHarness(options = {}) {
  return start({...options, productSchema: 19});
}
