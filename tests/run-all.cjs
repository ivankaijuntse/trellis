'use strict';
/*
 * Headless test harness (lane 0, board #625): runs every
 * tests/*.test.cjs suite in its own Node process and fails if any
 * suite fails. No dependencies, no build step:
 *
 *   node tests/run-all.cjs
 *
 * Lanes add suites as tests/<lane>.test.cjs (sync lane owns
 * tests/sync.*); this runner picks them up automatically. CI wiring
 * (.github/workflows) is integrator-owned; until it lands this
 * command is the check of record and PRs must quote its output.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const suites = fs
  .readdirSync(__dirname)
  .filter((name) => name.endsWith('.test.cjs'))
  .sort();

if (!suites.length) {
  console.error('no test suites found');
  process.exit(1);
}

let failed = 0;
for (const suite of suites) {
  console.log(`\n=== ${suite} ===`);
  const result = spawnSync(process.execPath, [path.join(__dirname, suite)], {
    stdio: 'inherit',
  });
  if (result.status !== 0) failed += 1;
}

console.log(
  `\n${suites.length - failed}/${suites.length} suites passed`
);
process.exit(failed ? 1 : 0);
