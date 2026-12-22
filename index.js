// index.js
// -----------------------------------------------------------------------------
// One-shot convenience runner: scrape the roster and place one round of
// calls to everyone currently eligible. This does NOT keep retrying anyone
// afterwards - for that, run retryScheduler.js as a long-running process
// alongside server.js. This file is equivalent to `npm run call --scrape`
// and exists mainly as a single command to kick off the very first round.
// -----------------------------------------------------------------------------

import 'dotenv/config';
import { initializeCallState, runEligibleCallBatch } from './callManager.js';

async function main() {
  console.log('=== Exam Staff Reminder Call Automation ===\n');

  console.log('[1/2] Scraping staff roster from manpowerX.co.in and syncing call-state...');
  await initializeCallState(true); // true = force a fresh scrape

  console.log('\n[2/2] Placing calls for everyone currently eligible...');
  const placed = await runEligibleCallBatch();

  console.log(`\n=== Done. ${placed.length} call(s) placed. ===`);
  console.log(
    'Reminder: start retryScheduler.js separately (and keep server.js running) ' +
      'if you want unanswered staff called again automatically.'
  );
}

main().catch((err) => {
  console.error('[index] Fatal error:', err);
  process.exit(1);
});
