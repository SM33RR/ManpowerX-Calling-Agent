// callStateStore.js
// -----------------------------------------------------------------------------
// Simple JSON-file-backed store tracking the status of every staff member's
// reminder call: how many attempts have been made, when the last attempt
// happened, and whether we have a final confirmed outcome yet. This is what
// lets the retry scheduler know who still needs to be called.
//
// Deliberately simple (one JSON file) to match the scale of an exam-duty
// roster (dozens/hundreds of staff, not thousands of concurrent writes). If
// you outgrow this, swap the read/write functions below for a real datastore
// (SQLite via better-sqlite3 is a natural next step) without changing any
// calling code elsewhere.
// -----------------------------------------------------------------------------

import fs from 'fs/promises';
import path from 'path';
import { isToday } from './scraper.js';

const STATE_FILE = path.resolve('./data/call-state.json');

async function readState() {
  try {
    const raw = await fs.readFile(STATE_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeState(state) {
  await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

/**
 * Adds any staff from `staffList` that aren't already tracked, as 'pending'
 * with zero attempts. Existing entries (already confirmed, or mid-retry) are
 * left untouched so re-running the scraper doesn't reset anyone's progress.
 * Keyed by phone number.
 * @param {Array<object>} staffList
 */
export async function ensureTracked(staffList) {
  const state = await readState();

  for (const staff of staffList) {
    if (!staff.phone) continue;
    if (!state[staff.phone]) {
      state[staff.phone] = {
        ...staff,
        status: 'pending',
        attempts: 0,
        last_call_sid: null,
        last_attempted_at: null,
        last_outcome: null,
        updated_at: new Date().toISOString(), // Ensures consistent date format
      };
    }
  }

  await writeState(state);
  return state;
}

/**
 * Returns entries that still need a call right now: status is 'pending' AND
 * either they've never been called, or enough time has passed since the
 * last attempt, AND they haven't hit the max attempt count, AND (if
 * `callOnlyOnExamDay` is true) their exam is happening today.
 * @param {number} retryIntervalMs
 * @param {number} maxAttempts
 * @param {boolean} callOnlyOnExamDay - if true, only staff whose exam_date
 *   is today are eligible; if false, the date is ignored (used for testing).
 */
export async function getEligibleForCall(retryIntervalMs, maxAttempts, callOnlyOnExamDay) {
  const state = await readState();
  const now = Date.now();

  return Object.values(state).filter((entry) => {
    if (entry.status !== 'pending') return false;
    if (entry.attempts >= maxAttempts) return false;
    if (entry.attempts === 0) return true;

    // Only check date and retry interval for entries that have been attempted before.
    if (callOnlyOnExamDay && !isToday(entry.exam_date)) return false;
    const lastAttempt = entry.last_attempted_at ? new Date(entry.last_attempted_at).getTime() : 0;
    if (now - lastAttempt < retryIntervalMs) return false;
    return true;
  });
}

/**
 * Records that a call was just placed for this phone number.
 * @param {string} phone
 * @param {string|null} callSid
 */
export async function recordAttempt(phone, callSid) {
  const state = await readState();
  if (!state[phone]) return;

  state[phone].attempts += 1;
  state[phone].last_call_sid = callSid;
  state[phone].last_attempted_at = new Date().toISOString();
  state[phone].updated_at = new Date().toISOString();

  await writeState(state);
}

/**
 * Records the outcome of a completed call attempt.
 * - 'confirmed_present' / 'confirmed_absent' -> marks the entry resolved;
 *   the scheduler will never call this person again.
 * - anything else (no_response, invalid_input, carrier_no-answer, etc.) ->
 *   leaves status as 'pending' so the scheduler retries later, UNLESS max
 *   attempts have now been reached, in which case status becomes 'exhausted'
 *   (needs manual follow-up - the system gives up automatically here).
 * @param {string} phone
 * @param {string} outcome
 * @param {number} maxAttempts
 */
export async function recordOutcome(phone, outcome, maxAttempts) {
  const state = await readState();
  if (!state[phone]) return;

  state[phone].last_outcome = outcome;
  state[phone].updated_at = new Date().toISOString();

  if (outcome === 'confirmed_present' || outcome === 'confirmed_absent') {
    state[phone].status = outcome;
  } else if (state[phone].attempts >= maxAttempts) {
    state[phone].status = 'exhausted';
  }
  // otherwise stays 'pending' - scheduler will pick it up again later

  await writeState(state);
}

export async function getAllState() {
  return readState();
}

// -----------------------------------------------------------------------------
// Per-call context, keyed by Twilio CallSid. Exists so the voice webhook
// flow in server.js never needs to put per-call data (name/date/time/role,
// loop count, provisional guess) in any URL's query string. Twilio's own
// docs describe custom query strings on the Call resource's initial `url`
// as unsupported on trial accounts ("only use... url: must specify one of
// the following template URLs") - and repeated real testing confirmed it:
// a query-string-free URL (like /voice/status) validated fine, while the
// exact same query string, even fully punctuation-free (base64url), did
// not, when used as the initial `url`. CallSid is included in every
// webhook Twilio sends for a call, from the very first one onward, so it's
// a reliable correlation key that needs no URL involvement at all.
// -----------------------------------------------------------------------------
const CALL_CONTEXT_FILE = path.resolve('./data/call-context.json');

async function readCallContext() {
  try {
    const raw = await fs.readFile(CALL_CONTEXT_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeCallContext(contexts) {
  await fs.mkdir(path.dirname(CALL_CONTEXT_FILE), { recursive: true });
  await fs.writeFile(CALL_CONTEXT_FILE, JSON.stringify(contexts, null, 2), 'utf-8');
}

/**
 * Creates the context for a newly-placed call. Called once, right after
 * `calls.create()` returns a SID.
 * @param {string} callSid
 * @param {{name: string, date: string, time: string, role: string}} data
 */
export async function saveCallContext(callSid, data) {
  const contexts = await readCallContext();
  // language starts unset ('null') so server.js knows to ask English vs.
  // Hindi on the very first /voice/greeting hit, then stores 'en' or 'hi'
  // once the caller picks one.
  contexts[callSid] = { ...data, loop: 0, provisional: null, language: null };
  await writeCallContext(contexts);
}

/**
 * Reads the context for an in-progress call, or null if there isn't one
 * (e.g. a stray/replayed webhook after cleanup).
 * @param {string} callSid
 */
export async function getCallContext(callSid) {
  const contexts = await readCallContext();
  return contexts[callSid] || null;
}

/**
 * Merges a partial update (e.g. an incremented loop count, or a newly
 * classified provisional guess) into an existing call's context.
 * @param {string} callSid
 * @param {object} patch
 */
export async function updateCallContext(callSid, patch) {
  const contexts = await readCallContext();
  if (!contexts[callSid]) return;
  contexts[callSid] = { ...contexts[callSid], ...patch };
  await writeCallContext(contexts);
}

/**
 * Removes a call's context once it's no longer needed (finalized, or the
 * call ended) - keeps call-context.json from growing without bound.
 * @param {string} callSid
 */
export async function deleteCallContext(callSid) {
  const contexts = await readCallContext();
  if (!(callSid in contexts)) return;
  delete contexts[callSid];
  await writeCallContext(contexts);
}