#!/usr/bin/env node
import { guardedMigrationPlan, migrationLanes } from '../services/supabase-api/test/consolidation/guarded-migration-plan.mjs';

if (process.argv.length!==3 || !migrationLanes.includes(process.argv[2])) {
  console.error('Usage: node scripts/export-lovelies-offline-migration-plan.mjs '+migrationLanes.join('|'));
  process.exitCode=2;
} else {
  const plan=guardedMigrationPlan(process.argv[2]);
  console.error(`Offline review only. SHA-256 ${plan.sha256}; ${plan.migrations.length} source migrations.`);
  process.stdout.write(plan.sql);
}
