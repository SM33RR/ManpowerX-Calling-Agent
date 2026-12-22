// callManager.js
// -----------------------------------------------------------------------------
// Shared call-placement logic, used both by triggerCalls.js (a single manual
// run) and retryScheduler.js (an ongoing process that keeps re-calling
// anyone who hasn't responded yet, until they do or attempts run out).
// -----------------------------------------------------------------------------

import twilio from 'twilio';
import 'dotenv/config';
import { scrapeStaffList, TEST_MODE, TEST_OVERRIDE_PHONE } from './scraper.js';
import { ensureTracked, getEligibleForCall, recordAttempt, saveCallContext } from './callStateStore.js';

const {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER,
  CALL_DELAY_MS,
  MAX_CALL_ATTEMPTS,
  RETRY_INTERVAL_MINUTES,
} = process.env;

// Strip a trailing slash if present - a stray slash in .env would otherwise
// produce a double-slash URL (e.g. "https://x.ngrok.io//voice/greeting")
// that doesn't match what server.js reconstructs when verifying Twilio's
// signature on the incoming request, breaking signature checks.
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');

if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
  throw new Error('Missing TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN in environment variables.');
}
if (!PUBLIC_BASE_URL) {
  throw new Error(
    'Missing PUBLIC_BASE_URL - Twilio needs a public URL to fetch TwiML from. ' +
      'Use ngrok (or similar) while developing locally, e.g. https://abcd1234.ngrok.io'
  );
}

// NOTE: an earlier version of this file assumed Twilio's trial-account
// docs meant `from` could be omitted entirely on trial accounts. That was
// wrong - `from` is a genuinely required field in the Call resource (the
// Twilio Node SDK validates this locally, before a request is even sent),
// so omitting it throws "Required parameter params['from'] missing"
// regardless of trial status. `from` must always be your Twilio-owned
// number or a verified Caller ID - IS_TRIAL_ACCOUNT no longer changes
// whether it's sent, only whether `method` is sent (see placeCall below).
export const IS_TRIAL_ACCOUNT = (process.env.IS_TRIAL_ACCOUNT ?? 'true') !== 'false';

if (!TWILIO_FROM_NUMBER) {
  throw new Error(
    'Missing TWILIO_FROM_NUMBER - required. Use your Twilio-assigned phone number (Console > ' +
      'Phone Numbers), or a number you have verified as a Caller ID.'
  );
}
if (IS_TRIAL_ACCOUNT) {
  console.log(
    '[callManager] IS_TRIAL_ACCOUNT is true (default) - `method` is omitted from every call ' +
      'creation request as a precaution against Twilio trial parameter restrictions. Set ' +
      'IS_TRIAL_ACCOUNT=false in .env once you upgrade to a paid account.'
  );
}

export const MAX_ATTEMPTS = Number(MAX_CALL_ATTEMPTS) || 5;
export const RETRY_INTERVAL_MS = (Number(RETRY_INTERVAL_MINUTES) || 20) * 60 * 1000;

// In TEST_MODE the exam-day gate is bypassed - your test project's exam
// date won't necessarily be today, and you still want to be able to test
// the call flow on demand. Once TEST_MODE=false, this reverts to whatever
// CALL_ONLY_ON_EXAM_DAY says (default: true).
export const CALL_ONLY_ON_EXAM_DAY = TEST_MODE
  ? false
  : (process.env.CALL_ONLY_ON_EXAM_DAY ?? 'true') !== 'false';

if (TEST_MODE) {
  console.log('[callManager] TEST_MODE is ON - exam-day gating is bypassed for testing.');
} else if (!CALL_ONLY_ON_EXAM_DAY) {
  // This log was removed in a previous step, re-adding for clarity.
  console.log('[callManager] CALL_ONLY_ON_EXAM_DAY is false - staff can be called any day, not just exam day.');
}

const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Loads the roster (scraping fresh, or reusing whatever was scraped before
 * if the portal is temporarily unreachable) and makes sure every staff
 * member has a tracked entry in the call-state store.
 * @param {boolean} forceScrape
 */
export async function initializeCallState(forceScrape = false) {
  let staffList = [];
  try {
    staffList = await scrapeStaffList();
  } catch (err) {
    console.warn(
      '[callManager] Scrape failed - continuing with whatever is already tracked ' +
        'in the call-state store.',
      err.message
    );
  }
  return ensureTracked(staffList);
}

async function placeCall(staff) {
  // Second line of defense: even if the call-state store already has a
  // real number tracked - e.g. a run happened before TEST_MODE was set
  // correctly, or the state file was edited by hand - TEST_MODE must
  // NEVER place a call to anything other than the verified test number.
  // This is checked here at call-time, independently of whatever
  // scraper.js already did when the record was first tracked.
  const dialNumber = TEST_MODE ? TEST_OVERRIDE_PHONE : staff.phone;

  if (TEST_MODE && staff.phone !== TEST_OVERRIDE_PHONE) {
    console.log(
      `[callManager] TEST_MODE: would call ${staff.staff_name} at ${staff.phone} in production - ` +
        `actually calling verified test number ${TEST_OVERRIDE_PHONE} instead.`
    );
  }

  try {
    const callParams = {
      to: dialNumber,
      from: TWILIO_FROM_NUMBER,
      // Fully static - no query string. Twilio's own docs describe custom
      // query strings on this field as unsupported on trial accounts, and
      // testing confirmed it: a query-free URL like /voice/status
      // validates fine, the exact same URL with any query string (even
      // one with zero punctuation) does not. Per-call data is looked up
      // server-side via CallSid instead - see saveCallContext below.
      url: `${PUBLIC_BASE_URL}/voice/greeting`,
      // statusCallback is explicitly documented as allowed on trial
      // accounts - this is what finally lets /voice/status in server.js
      // catch busy/no-answer/failed calls that never connect, instead of
      // leaving them stuck as 'pending' until MAX_CALL_ATTEMPTS.
      statusCallback: `${PUBLIC_BASE_URL}/voice/status`,
    };

    if (!IS_TRIAL_ACCOUNT) {
      // `method` (the HTTP method Twilio uses to fetch the initial TwiML)
      // defaults to POST anyway, so omitting it while on trial costs
      // nothing and removes one more parameter from the request as a
      // precaution - only add it back explicitly once upgraded.
      callParams.method = 'POST';
    }

    const call = await twilioClient.calls.create(callParams);

    // Store what /voice/greeting needs to say, keyed by the CallSid Twilio
    // just gave us - it'll be in the body of every webhook for this call,
    // including the very first one, so server.js can look this up without
    // any of it ever touching a URL.
    await saveCallContext(call.sid, {
      name: staff.staff_name ?? '',
      date: staff.exam_date ?? '',
      time: staff.reporting_time ?? '',
      role: staff.staff_role ?? '',
    });

    // Always record against staff.phone (the key ensureTracked used), not
    // dialNumber - so retry bookkeeping stays correct even when TEST_MODE
    // is redirecting the actual outbound call elsewhere.
    await recordAttempt(staff.phone, call.sid);
    console.log(
      `[callManager] Call placed to ${staff.staff_name} (${dialNumber}) - call_sid: ${call.sid}`
    );
  } catch (err) {
    console.error(`[callManager] Failed to call ${staff.staff_name} (${dialNumber}):`, err.message);
    // Still record the attempt so a persistently bad number doesn't get
    // retried forever within the same poll cycle.
    await recordAttempt(staff.phone, null);
  }
}

/**
 * Places calls to everyone currently eligible: never called yet, or due for
 * a retry, and under the max attempt limit. Safe to call repeatedly - it's a
 * no-op if nobody is currently eligible.
 */
export async function runEligibleCallBatch() {
  const eligible = await getEligibleForCall(RETRY_INTERVAL_MS, MAX_ATTEMPTS, CALL_ONLY_ON_EXAM_DAY);

  if (eligible.length === 0) {
    console.log('[callManager] No staff currently eligible for a call.');
    return [];
  }

  console.log(`[callManager] Placing calls for ${eligible.length} eligible staff member(s)...`);
  const delayMs = Number(CALL_DELAY_MS) || 2000;

  for (const staff of eligible) {
    await placeCall(staff);
    await delay(delayMs);
  }

  return eligible;
}