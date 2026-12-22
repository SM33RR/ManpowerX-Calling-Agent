// retryScheduler.js
// -----------------------------------------------------------------------------
// Long-running process: keeps re-calling anyone who hasn't given a confirmed
// response yet, checking on a short poll interval, until either they
// respond (confirmed_present / confirmed_absent) or MAX_CALL_ATTEMPTS is
// reached - at which point they're marked 'exhausted' and left for manual
// follow-up rather than called indefinitely.
//
// Run this ALONGSIDE server.js, in its own terminal (or process manager):
//   node retryScheduler.js
//   node retryScheduler.js --no-scrape    (skip the scrape at startup)
// -----------------------------------------------------------------------------

import 'dotenv/config';
import {
  initializeCallState,
  runEligibleCallBatch,
  RETRY_INTERVAL_MS,
  MAX_ATTEMPTS,
  CALL_ONLY_ON_EXAM_DAY,
} from './callManager.js';
import { TEST_MODE } from './scraper.js';

// How often we check for anyone eligible to be called. This is deliberately
// shorter than RETRY_INTERVAL_MS itself (the per-person wait between call
// attempts) so people become eligible close to on-schedule rather than
// waiting for the next multiple of RETRY_INTERVAL_MS.
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 60 * 1000;

// How often we re-scrape the whole roster to pick up newly assigned staff
// ("new entries") who weren't tracked yet. Independent of POLL_INTERVAL_MS
// since a full scrape is much more expensive than a state-file check.
const RESCRAPE_INTERVAL_MS = (Number(process.env.RESCRAPE_INTERVAL_MINUTES) || 180) * 60 * 1000;

const SCRAPE_ON_START = !process.argv.includes('--no-scrape');

async function tick() {
  try {
    await runEligibleCallBatch();
  } catch (err) {
    console.error('[retryScheduler] Error while running a call batch:', err);
  }
}

async function rescrapeTick() {
  try {
    console.log('[retryScheduler] Re-scraping roster to pick up new entries...');
    await initializeCallState(true);
  } catch (err) {
    console.error('[retryScheduler] Error while re-scraping:', err);
  }
}

async function main() {
  console.log(
    `[retryScheduler] Starting. TEST_MODE=${TEST_MODE}. Checking every ${POLL_INTERVAL_MS / 1000}s. ` +
      `Retry interval per person: ${RETRY_INTERVAL_MS / 60000} min. ` +
      `Max attempts per person: ${MAX_ATTEMPTS}. ` +
      `Call only on exam day: ${CALL_ONLY_ON_EXAM_DAY}. ` +
      `Re-scraping every ${RESCRAPE_INTERVAL_MS / 60000} min.`
  );

  await initializeCallState(SCRAPE_ON_START);
  await tick(); // place the first eligible batch immediately

  setInterval(tick, POLL_INTERVAL_MS);
  setInterval(rescrapeTick, RESCRAPE_INTERVAL_MS);
}

main().catch((err) => {
  console.error('[retryScheduler] Fatal error on startup:', err);
  process.exit(1);
});