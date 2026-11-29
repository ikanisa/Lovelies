import {fixture as create} from './restore-database-fixture.mjs';
export * from './restore-database-fixture.mjs';

export function fixture(t, options = {}) {
  return create(t, {...options,harness:{...options.harness,productSchema:19}});
}
