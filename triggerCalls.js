// triggerCalls.js
// -----------------------------------------------------------------------------
// Manual one-off entry point: scrape the roster, make sure every staff
// member is tracked in the call-state store, then place calls to everyone
// currently eligible (i.e. anyone not yet called, or due for a retry).
//
// For automatic, ongoing retries that keep calling people until they
// respond, run retryScheduler.js instead (it does the same thing, but on a
// loop, forever). You can run this file once to kick things off immediately
// and then start retryScheduler.js for the ongoing retry behavior - they
// share the same call-state store, so nobody gets double-called.
// -----------------------------------------------------------------------------

import 'dotenv/config';
import { initializeCallState, runEligibleCallBatch } from './callManager.js';

async function main() {
  const forceScrape = process.argv.includes('--scrape');
  await initializeCallState(forceScrape);
  const placed = await runEligibleCallBatch();
  console.log(`[triggerCalls] Done. ${placed.length} call(s) placed this run.`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[triggerCalls] Fatal error:', err);
    process.exit(1);
  });
