# Exam Staff Reminder Call Automation (Twilio)

Scrapes exam-duty staff assignments from an authenticated manpowerX.co.in
portal, places outbound reminder calls via Twilio Voice, and keeps retrying
anyone who doesn't give a confirmed response - until they do, or a max
attempt count is reached. Staff can respond by pressing a key (1/2) or by
speaking, and every response is read back to them for confirmation before
it's treated as final.

## File architecture

```
exam-call-automation/
├── package.json
├── .env.example
├── .env                       # you create this (gitignored)
├── scraper.js                 # login + scrape manpowerX.co.in roster
├── callStateStore.js          # tracks each staff member's call status/attempts
├── callManager.js             # shared Twilio call-placement logic
├── triggerCalls.js            # manual one-off: place one round of calls
├── retryScheduler.js          # long-running: keep retrying until answered
├── server.js                  # TwiML voice flow + confirmation handling
├── index.js                   # convenience: scrape + one round of calls
├── data/
│   ├── staff-list.json        # generated - scraped + normalized staff records
│   ├── call-state.json        # generated - per-person status/attempt tracking
│   └── call-context.json      # generated - per-in-progress-call name/date/time/role/loop
└── logs/
    └── confirmation-log.json  # generated - one entry per FINAL call outcome
```

## How the call flow works

**Placing calls:**
1. `retryScheduler.js` (or `triggerCalls.js` for a single manual round) asks
   `callStateStore.js` who is currently eligible: never called yet, or
   enough time has passed since their last attempt, and they haven't hit
   `MAX_CALL_ATTEMPTS`.
2. For each eligible person, `callManager.js` places a Twilio call pointing
   at `POST /voice/greeting?name=...&date=...&time=...` on your server, and
   records the attempt.

**During the call (`server.js`):**
1. `/voice/greeting` speaks the reminder and gathers either a keypress (1/2)
   or spoken yes/no in one `<Gather>`.
2. `/voice/interpret` classifies what was pressed/said:
   - **Understood clearly** -> reads it back ("I heard that you WILL be
     present... press 1 if correct, press 2 to try again") via
     `/voice/confirm`, rather than trusting it immediately.
   - **Not understood** -> replays the original question, up to
     `IN_CALL_RETRY_LIMIT` times.
3. `/voice/confirm` finalizes the outcome only once the person presses 1 to
   confirm the read-back was accurate. Pressing 2 (or anything else, or
   silence) loops back to re-ask instead of guessing.
4. If the retry limit is used up without a confirmed answer, the call ends
   and is logged as unconfirmed *for this attempt* - `retryScheduler.js`
   will call again later, as a fresh attempt.
5. `/voice/status` separately catches calls that never connected at all
   (busy, no-answer, failed) and feeds those into the same retry logic.

**Retrying until answered:**
- Every outcome that isn't `confirmed_present` or `confirmed_absent` leaves
  that person's status as `pending` in `call-state.json`.
- `retryScheduler.js` polls every `POLL_INTERVAL_MS` and re-calls anyone
  `pending` whose last attempt was more than `RETRY_INTERVAL_MINUTES` ago.
- Once someone hits `MAX_CALL_ATTEMPTS` without a confirmed response, their
  status becomes `exhausted` - the system stops calling them automatically
  and they need manual follow-up. (Calling indefinitely forever isn't a
  good default even if requested implicitly by "keep trying" - a cap avoids
  turning this into unwanted repeated contact. Set `MAX_CALL_ATTEMPTS` very
  high if you genuinely want it to keep going far longer.)
- `logs/confirmation-log.json` keeps every finalized outcome across every
  attempt (a full history); `data/call-state.json` reflects only the
  *current* status per person.

## Step-by-step setup

```bash
# 1. Create the project folder and move into it
mkdir exam-call-automation && cd exam-call-automation

# 2. Copy in the files provided
# (package.json, scraper.js, callStateStore.js, callManager.js,
#  triggerCalls.js, retryScheduler.js, server.js, index.js, .env.example)

# 3. Install dependencies
npm install

# 4. Install the Playwright browser binary (one-time, for the scraper)
npx playwright install chromium

# 5. Create a Twilio account (if you don't have one) and note down:
#    - Account SID and Auth Token (Twilio Console dashboard)
#    - A Twilio phone number capable of voice calls

# 6. Create your real .env file from the template
cp .env.example .env
# then fill in:
#   MANPOWERX_USERNAME, MANPOWERX_PASSWORD, MANPOWERX_LOGIN_URL, MANPOWERX_ROSTER_URL
#   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER
#   PUBLIC_BASE_URL  <-- must be publicly reachable, see step 7
#   TEST_MODE=true, TEST_EXAM_NAME=SSC (only scrapes exams with this name while testing)
#   TEST_OVERRIDE_PHONE=+917042712128  <-- defaults to this if unset; only used while TEST_MODE=true
#   (MAX_CALL_ATTEMPTS, RETRY_INTERVAL_MINUTES etc. have sensible defaults -
#    only change them if you want different retry behavior)

# 7. Expose your webhook server publicly (Twilio must reach it, even in dev)
npx ngrok http 3000
#    Copy the printed https://xxxx.ngrok-free.app URL into PUBLIC_BASE_URL
#    in .env (no trailing slash).

# 8. Fill in the real selectors in scraper.js (every TODO_SELECTOR marker)

# 9. Test the scraper in isolation first
npm run scrape
#    -> check data/staff-list.json looks correct before placing any real calls

# 10. Start the webhook server (its own terminal tab)
npm start

# 11. Start the retry scheduler (a SEPARATE terminal tab, kept running)
npm run retry
#    This places the first round of calls immediately, then keeps checking
#    every POLL_INTERVAL_MS for anyone still pending and due for a retry.

#    -- OR, for a single manual round instead of continuous retrying --
npm run call
node triggerCalls.js --scrape   # force a fresh scrape first
node index.js                   # scrape + one round, in one command
```

## Testing before calling real staff

Twilio provides test credentials and "magic" phone numbers that simulate
call outcomes (answered, busy, failed) without placing a real call or
charging you - useful for testing the whole flow, including the retry loop,
before pointing it at real numbers. Search "Twilio test credentials" in
their docs, since these occasionally change.

You can also call your **own** phone number first (a real Twilio call, to a
number you own) to hear exactly what staff will hear, including the
read-back confirmation step, before rolling this out.

## Notes & things you'll still need to decide

- **Selectors**: every `TODO_SELECTOR` in `scraper.js` is a placeholder -
  the scraper won't work until these are filled in against the real site.
- **PUBLIC_BASE_URL must stay valid for the whole run, in BOTH processes**:
  a free ngrok tunnel changes URL every restart, and `server.js` and
  `retryScheduler.js`/`triggerCalls.js` are separate Node processes that
  each only read `.env` at their own startup. Updating `.env` after
  changing the ngrok URL isn't enough by itself - restart **both**
  processes, or one of them will keep signing/validating against a stale
  URL while the other uses the new one, which breaks `X-Twilio-Signature`
  verification (`verifyTwilioSignature` will log the exact URL it
  validated against on rejection - compare that to your current ngrok URL
  first if this happens). `PUBLIC_BASE_URL` also has any trailing slash
  stripped automatically in both files, so an accidental `.env` value
  like `https://x.ngrok.io/` can't silently cause a double-slash mismatch
  either. For anything beyond short-term testing, move to a paid/static
  tunnel or a real deployed server so the URL stops changing at all.

- **No per-call data ever goes in a URL, anywhere, for any route**: this
  replaced an earlier fix that tried packing `name`/`date`/`time`/`role`
  into a punctuation-free base64url query token. That still failed -
  real testing showed `/voice/status` (no query string at all) validated
  fine while the exact same request type with *any* query string on the
  Call's initial `url` field did not, even with zero punctuation left in
  it. That matches Twilio's own trial-account docs, which describe custom
  query strings on that specific field as unsupported. The fix: every
  route's URL is now fully static (`/voice/greeting`, `/voice/interpret`,
  `/voice/confirm`, `/voice/status`), and all per-call state (name, date,
  time, role, in-call retry count, provisional guess) lives in
  `data/call-context.json`, keyed by Twilio's CallSid - which arrives in
  the body of every webhook for a call, including the very first one, so
  no URL involvement is needed at all. `callManager.js` writes the initial
  context right after `calls.create()` returns a SID;
  `saveCallContext`/`getCallContext`/`updateCallContext`/`deleteCallContext`
  in `callStateStore.js` manage it from there, with entries cleaned up
  once a call is finalized or ends (via `/voice/status`).
- **`callStateStore.js` uses a single JSON file with no locking.** At the
  scale of an exam-duty roster this is fine, but if `server.js` and
  `retryScheduler.js` happen to write at the exact same moment, one write
  could be lost. For higher volume, swap the read/write functions in
  `callStateStore.js` for a real datastore (e.g. `better-sqlite3`) - nothing
  else needs to change.
- **In-call retry vs call-level retry are two different things**:
  `IN_CALL_RETRY_LIMIT` controls re-asking within a *single phone call*
  (e.g. "sorry, didn't catch that, let's try again"). `MAX_CALL_ATTEMPTS`
  controls how many separate *calls* get placed over time. Both exist so a
  person isn't stuck on the phone forever, but also isn't given up on after
  one bad connection.
- **Voice used**: `Polly.Matthew` (Amazon Polly via Twilio's `<Say>`, no
  extra account needed). Swap the voice name in `server.js` for a different
  one if you prefer.
- **Data retention**: staff phone numbers and call outcomes are written to
  `data/` and `logs/` in plaintext. Both are gitignored, but treat this as
  sensitive data at rest given payroll consequences are tied to the
  recorded outcome - restrict file access and set a deletion/rotation policy.
- **Webhook authenticity**: `/voice/*` routes now verify Twilio's
  `X-Twilio-Signature` header by default (`verifyTwilioSignature` in
  `server.js`), so requests that didn't actually come from Twilio are
  rejected with a 403. This requires `PUBLIC_BASE_URL` to exactly match
  the URL Twilio is calling (protocol, host, path) - if it drifts (e.g.
  ngrok gave you a new URL and you forgot to update `.env`), signature
  checks will start failing. For local testing only, you can temporarily
  set `VERIFY_TWILIO_SIGNATURE=false` in `.env` - re-enable (or just leave
  it unset, since the default is on) before calling real staff.

- **`from` is always required**: an earlier note here claimed Twilio
  trial accounts reject the `from` parameter entirely - that was wrong.
  `from` is a required field in the Call resource (the Twilio Node SDK
  validates this locally and throws `Required parameter params['from']
  missing` if it's absent, regardless of trial status). `from` must
  always be set to `TWILIO_FROM_NUMBER` - either your Twilio-assigned
  number (Console > Phone Numbers) or a number you've verified as a
  Caller ID.

- **`statusCallback` is wired up**: every call now sets `statusCallback`
  to `/voice/status` - the route was already built in `server.js` but
  nothing was pointing at it before, so busy/no-answer/failed calls were
  silently left `pending` until `MAX_CALL_ATTEMPTS` ran out instead of
  being recorded immediately. `method` is omitted while
  `IS_TRIAL_ACCOUNT=true` (default) as a lower-risk precaution - it
  defaults to `POST` regardless, so nothing is lost either way. Set
  `IS_TRIAL_ACCOUNT=false` once you upgrade to a paid account to send it
  explicitly again.

- If you're still seeing a genuine Twilio parameter-rejection error after
  this fix, it's worth checking `TWILIO_FROM_NUMBER` itself: it must be
  either the actual phone number Twilio assigned to your account (visible
  under Phone Numbers in the Console), or a number verified as a Caller
  ID - not just any arbitrary number.

- **Test-mode phone override, enforced twice**: `scraper.js` redirects
  scraped phone numbers to `TEST_OVERRIDE_PHONE` when `TEST_MODE=true`
  (defaults to `+917042712128` if not set in `.env`). `callManager.js`
  enforces this a *second* time at the moment a call is actually placed,
  regardless of what's tracked in `data/call-state.json` - so even a
  leftover real number from a run made before `TEST_MODE` was set
  correctly, or a hand-edited state file, can never actually be dialed
  while `TEST_MODE=true`. It logs the real number it would have called in
  production either way, so you can see who a real run would reach.

- **`TEST_MODE` must be the exact lowercase string `true`** - `True`,
  `TRUE`, `1`, etc. all silently evaluate to `false`, meaning the scraper
  runs in full production mode (scrapes today's real exams and tries to
  call real, unverified numbers - which then fail with a Twilio trial
  error). `scraper.js` now warns on startup if `TEST_MODE` is set to
  anything other than exactly `true` or `false`. Also remember: **env vars
  only load when a process starts** - if you edit `.env` while a terminal
  is already running, that terminal keeps using the old values until
  you restart it.

- **Test-mode exam filter**: while `TEST_MODE=true`, `scraper.js` only
  scrapes exams whose Exam Name matches `TEST_EXAM_NAME` (default `SSC`),
  and skips the "project start date must be today" check entirely - so a
  test record doesn't need to be dated today to be picked up. Both of
  these only apply in `TEST_MODE`; in production every exam happening
  today is scraped and called, regardless of its name.

## Reporting time now comes from the Assign Manpower page

An earlier version of the scraper read the Attendance page's "Punch In"
column as the reporting time, which is actually an arrival timestamp, not
the scheduled time. `scraper.js` now visits the Assign Manpower page (the
"Assign" button in the Assign To column) for each project, reads the
scheduled reporting time there, and matches it to the Attendance page's
records (name, role, email, phone) by email. The Attendance page no
longer needs to supply reporting time or a venue address - just contact
info. `scrapeAssignManpowerTable()`'s column indices are confirmed against
a real screenshot: `[checkbox, ID, Exam Name, Manpower Name, Role,
Reporting Time From, Reporting Time To, Exam Duration/Shift, Date,
Status]` - "Reporting Time From" is used as the reporting time read out
on the call.

## Testing without hitting the live site every scrape

You don't need `TEST_MODE` or a live scrape to exercise the *call and
confirmation* logic - `retryScheduler.js` and `triggerCalls.js` both read
from `data/call-state.json`, so you can hand-write a single fake entry
there and skip scraping entirely:

```json
{
  "+91XXXXXXXXXX": {
    "staff_name": "Test User",
    "staff_role": "Invigilator",
    "phone": "+91XXXXXXXXXX",
    "exam_date": "2026-09-16",
    "reporting_time": "9:00 AM",
    "status": "pending",
    "attempts": 0,
    "last_call_sid": null,
    "last_attempted_at": null,
    "last_outcome": null,
    "updated_at": "2026-09-16T00:00:00.000Z"
  }
}
```

Use a number you've verified in the Twilio Console (Trial accounts can
only call verified numbers). Then run:

```bash
node retryScheduler.js --no-scrape
```

This exercises the full greeting -> gather -> read-back -> confirm ->
retry loop, including timing and `MAX_CALL_ATTEMPTS`, without ever
touching manpowerX.co.in. Twilio's test credentials and "magic" numbers
(see above) can simulate busy/no-answer/failed outcomes the same way.

To test the scraper itself against the live site without risking real
calls, leave `TEST_MODE=true` (with `TEST_EXAM_NAME` set to an exam you
know exists, default `SSC`) and run `npm run call` or `node index.js` -
the console will show the real staff numbers found, and the actual call
will go to `TEST_OVERRIDE_PHONE`.

## Switching from testing to production

1. Fill in the remaining `TODO_SELECTOR` in `scraper.js` - as of this
   version that's just the Project List pagination selector (only page 1
   is scraped; the Assign Manpower column indices are already confirmed).
2. Set `TEST_MODE=false` in `.env`. This makes `scraper.js` process every
   project instead of just `TEST_EXAM_NAME`, re-enables the "start date
   must be today" filter, and stops overriding phone numbers with
   `TEST_OVERRIDE_PHONE`.
3. Confirm `PUBLIC_BASE_URL` matches your actual running tunnel/domain and
   `VERIFY_TWILIO_SIGNATURE` is not set to `false`.
4. Upgrade your Twilio account from trial (or verify every real staff
   number, which isn't practical at scale) - trial accounts can only call
   numbers you've manually verified.# ManpowerX-Calling-Agent
