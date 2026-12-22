// server.js
// -----------------------------------------------------------------------------
// Express server that serves TwiML for outbound Twilio calls and drives the
// confirmation conversation: ask English or Hindi, speak the reminder,
// accept a keypress OR speech, read back what was understood, and only
// finalize the outcome once the person confirms it's correct. Anyone who
// doesn't respond clearly gets re-asked a couple of times within the same
// call; if that still fails, the call ends and retryScheduler.js will call
// them again later.
//
// Routes:
//   POST /voice/greeting        - first hit of a call. If no language has
//                                  been picked yet, asks English or Hindi.
//                                  Otherwise speaks the reminder (in the
//                                  chosen language) and gathers a keypress
//                                  or speech.
//   POST /voice/language        - handles the language pick, stores it on
//                                  the call context, then redirects back to
//                                  /voice/greeting to ask the real question.
//   POST /voice/interpret       - classifies what was pressed/said. If
//                                  clear, moves to a read-back confirmation.
//                                  If unclear, replays the question (up to a
//                                  retry limit) or gives up for this call.
//   POST /voice/confirm         - reads back "press 1 if that's correct".
//                                  Finalizes on '1', otherwise loops back.
//   POST /voice/status          - carrier-level call status events
//                                  (completed / no-answer / busy / failed).
//
// NONE of these routes carry any per-call data (name/date/time/role, loop
// count, language, provisional guess) in their URLs - every URL used here
// is fully static AND fully absolute (built from PUBLIC_BASE_URL), never a
// bare path like '/voice/language'. Twilio's own docs describe custom
// query strings on the Call resource's initial `url` field as unsupported
// on trial accounts, and real testing confirmed it: a query-string-free
// URL (like /voice/status) validated fine, while the exact same query
// string - even reduced to pure base64url with zero punctuation - did not,
// when used as that field. Separately (and this is the fix in this
// revision): a RELATIVE action URL inside <Gather>/<Redirect> - which
// Twilio has to resolve itself against the current document before
// fetching it - was found to fail outright on this trial account, even
// though the exact same host/tunnel had just been fetched successfully
// moments earlier for the absolute `url`/`statusCallback` requests. Server
// logs showed zero incoming requests for the relative-action route at all,
// while the call ended with Twilio's own "we cannot reach your TwiML
// server" message - i.e. Twilio never even tried reaching this machine for
// that hop. Making every action/redirect fully absolute removes Twilio's
// own relative-URL resolution from the picture entirely.
// Per-call state instead lives in call-context.json (see
// callStateStore.js), keyed by Twilio's CallSid, which is present in the
// body of every webhook for a call, including the very first one.
//
// CRASH-SAFETY: every route below is wrapped so a thrown/rejected error
// inside the handler can NEVER take the whole process down. Previously an
// unhandled rejection in an async Express handler (e.g. a file-system
// hiccup in callStateStore.js) had nowhere to go; on modern Node that
// crashes the entire server, which then makes every *later* Twilio request
// - including ones for calls already in progress - fail to connect at all.
// That matches "IVR asks the question, I answer, and it errors out" far
// better than a simple bad-TwiML response would: the first request (the
// greeting) succeeds, then the process dies before /voice/interpret can
// answer the next one. asyncRoute() below catches that class of bug so a
// single bad request degrades to an apology message instead of taking the
// whole server offline for every other in-flight call too.
// -----------------------------------------------------------------------------

import express from 'express';
import twilio from 'twilio';
import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import { recordOutcome, getCallContext, updateCallContext, deleteCallContext } from './callStateStore.js';

const { VoiceResponse } = twilio.twiml;

const app = express();
const PORT = process.env.PORT || 3000;
// Strip a trailing slash if present - a stray slash in .env would otherwise
// produce a double-slash URL here (e.g. "https://x.ngrok.io//voice/greeting")
// that doesn't match what Twilio actually signed, breaking signature checks.
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');

// How many times we'll replay the question within a single call if we can't
// understand the response, or the person says the read-back was wrong.
const IN_CALL_RETRY_LIMIT = Number(process.env.IN_CALL_RETRY_LIMIT) || 2;

// Must match callManager.js's MAX_ATTEMPTS logic (kept independent here so
// this file doesn't need Twilio credentials just to run the webhook routes).
const MAX_CALL_ATTEMPTS = Number(process.env.MAX_CALL_ATTEMPTS) || 5;

// Twilio posts form-encoded bodies (application/x-www-form-urlencoded).
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

if (!PUBLIC_BASE_URL && (process.env.VERIFY_TWILIO_SIGNATURE ?? 'true') !== 'false') {
  throw new Error(
    'Missing PUBLIC_BASE_URL in environment variables - required to verify X-Twilio-Signature. ' +
      'Set it (must match what Twilio actually calls), or set VERIFY_TWILIO_SIGNATURE=false for local testing only.'
  );
}

// Safety net: log-and-survive instead of crashing the whole process on a
// stray unhandled rejection or synchronous throw that slips past
// asyncRoute() (e.g. in middleware, or in the app.listen callback). Without
// this, one bad request could take down every in-progress call, not just
// the one that triggered it.
process.on('unhandledRejection', (err) => {
  console.error('[server] Unhandled rejection (process kept alive):', err);
});
process.on('uncaughtException', (err) => {
  console.error('[server] Uncaught exception (process kept alive):', err);
});

// Logs every incoming request the instant it arrives, before signature
// verification or any route logic runs. If a request never shows up here
// at all, the problem is network/tunnel-level (Twilio couldn't reach this
// process), not a bug in the route handlers below - that distinction is
// otherwise hard to see from the outside.
app.use((req, res, next) => {
  if (req.path.startsWith('/voice/')) {
    console.log(`[server] Incoming ${req.method} ${req.path} (call_sid=${req.body?.CallSid ?? 'n/a'})`);
  }
  next();
});

const CONFIRMATION_LOG_FILE = path.resolve('./logs/confirmation-log.json');

async function appendConfirmationLog(entry) {
  let existing = [];
  try {
    existing = JSON.parse(await fs.readFile(CONFIRMATION_LOG_FILE, 'utf-8'));
  } catch {
    // file doesn't exist yet - start fresh
  }
  existing.push(entry);
  await fs.mkdir(path.dirname(CONFIRMATION_LOG_FILE), { recursive: true });
  await fs.writeFile(CONFIRMATION_LOG_FILE, JSON.stringify(existing, null, 2), 'utf-8');
}

/**
 * Writes the final, confirmed outcome of a call attempt to both the
 * human-readable confirmation log and the call-state store (which is what
 * retryScheduler.js reads to decide who still needs calling), then cleans
 * up that call's context - it's no longer needed once finalized.
 */
async function finalizeOutcome({ callSid, toNumber, name, date, time, language, confirmation, inputMethod, digits, speechTranscript }) {
  console.log(`[voice] FINAL for ${name} (${toNumber}): ${confirmation} (call_sid=${callSid})`);

  await appendConfirmationLog({
    received_at: new Date().toISOString(),
    call_sid: callSid,
    staff_name: name,
    phone: toNumber,
    exam_date: date,
    reporting_time: time,
    language: language ?? null,
    input_method: inputMethod ?? null,
    digits_pressed: digits ?? null,
    speech_transcript: speechTranscript ?? null,
    confirmation,
  });

  await recordOutcome(toNumber, confirmation, MAX_CALL_ATTEMPTS);
  await deleteCallContext(callSid);
}

// -----------------------------------------------------------------------------
// Language content. Everything the caller hears lives here, in one place,
// so English and Hindi always stay in sync structurally (same set of
// prompts) even though the wording differs.
// -----------------------------------------------------------------------------
const VOICE_EN = { voice: 'Polly.Matthew' };
// Polly.Aditi is Twilio's standard (non-neural) Hindi voice, so it works on
// every account tier without needing engine: 'neural'. Swap to
// { voice: 'Polly.Kajal', language: 'hi-IN' } later if the account supports
// neural voices and a more natural-sounding voice is wanted.
const VOICE_HI = { voice: 'Polly.Aditi', language: 'hi-IN' };

const MESSAGES = {
  en: {
    voice: VOICE_EN,
    gatherHints: 'yes, no, left, not left, one, two',
    speechLanguage: 'en-IN',
    reminder: ({ name, role, time, loop }) =>
      loop === 0
        ? `Hi ${name}, this is a reminder for your exam duty as ${role}. ` +
          `Reporting time is at ${time}. ` +
          `Have you left for the test centre? ` +
          `Press 1, or say yes, if you have left. ` +
          `Press 2, or say no, if you have not left yet. ` +
          `Please note, failure to be present will affect your payroll.`
        : `Sorry, I did not catch that. ` +
          `Press 1, or say yes, if you have left for the test centre as ${role}, ` +
          `reporting time ${time}. ` +
          `Press 2, or say no, if you have not left yet.`,
    readBack: (confirmed) =>
      confirmed === 'confirmed_present'
        ? 'that you HAVE left for the test centre'
        : 'that you have NOT left for the test centre',
    confirmPrompt: (readBack) => `I heard ${readBack}. If that is correct, press 1. If that is incorrect, press 2 to try again.`,
    couldNotConfirmGather: 'We could not confirm your response. Goodbye.',
    couldNotProcess: 'We could not process your response. Goodbye.',
    gaveUpUnderstanding: 'We were unable to get a clear response. This has been logged, and we will try calling again later. Goodbye.',
    gaveUpConfirming: 'We were unable to confirm your response. This has been logged, and we will try calling again later. Goodbye.',
    thanksPresent: 'Thank you for confirming. We will see you at the venue. Goodbye.',
    thanksAbsent: 'Thank you. Your response has been recorded. Please contact your coordinator as soon as possible. Goodbye.',
    technicalDifficulty: 'Sorry, we are facing a technical issue. We will call you again shortly. Goodbye.',
  },
  hi: {
    voice: VOICE_HI,
    gatherHints: 'हाँ, नहीं, निकल गया, नहीं निकला',
    speechLanguage: 'hi-IN',
    reminder: ({ name, role, time, loop }) =>
      loop === 0
        ? `नमस्ते ${name} जी, यह आपकी परीक्षा ड्यूटी के लिए एक अनुस्मारक कॉल है, आपकी भूमिका ${role} के रूप में है। ` +
          `रिपोर्टिंग समय ${time} बजे है। ` +
          `क्या आप परीक्षा केंद्र के लिए निकल चुके हैं? ` +
          `अगर आप निकल चुके हैं, तो 1 दबाएं, या हाँ कहें। ` +
          `अगर आप अभी तक नहीं निकले हैं, तो 2 दबाएं, या नहीं कहें। ` +
          `कृपया ध्यान दें, उपस्थित न होने पर आपके वेतन पर असर पड़ेगा।`
        : `माफ़ कीजिए, मुझे आपकी बात समझ नहीं आई। ` +
          `अगर आप ${role} के रूप में परीक्षा केंद्र के लिए निकल चुके हैं, रिपोर्टिंग समय ${time} बजे, तो 1 दबाएं या हाँ कहें। ` +
          `अगर अभी तक नहीं निकले हैं, तो 2 दबाएं या नहीं कहें।`,
    readBack: (confirmed) =>
      confirmed === 'confirmed_present'
        ? 'कि आप परीक्षा केंद्र के लिए निकल चुके हैं'
        : 'कि आप अभी तक परीक्षा केंद्र के लिए नहीं निकले हैं',
    confirmPrompt: (readBack) => `मैंने सुना ${readBack}। अगर यह सही है, तो 1 दबाएं। अगर यह गलत है, तो फिर से कोशिश करने के लिए 2 दबाएं।`,
    couldNotConfirmGather: 'हम आपकी प्रतिक्रिया की पुष्टि नहीं कर पाए। नमस्ते।',
    couldNotProcess: 'हम आपकी प्रतिक्रिया को समझ नहीं पाए। नमस्ते।',
    gaveUpUnderstanding: 'हम आपकी स्पष्ट प्रतिक्रिया प्राप्त नहीं कर पाए। इसे दर्ज कर लिया गया है, और हम बाद में फिर से कॉल करेंगे। नमस्ते।',
    gaveUpConfirming: 'हम आपकी प्रतिक्रिया की पुष्टि नहीं कर पाए। इसे दर्ज कर लिया गया है, और हम बाद में फिर से कॉल करेंगे। नमस्ते।',
    thanksPresent: 'पुष्टि करने के लिए धन्यवाद। हम आपको स्थान पर देखेंगे। नमस्ते।',
    thanksAbsent: 'धन्यवाद। आपकी प्रतिक्रिया दर्ज कर ली गई है। कृपया जल्द से जल्द अपने समन्वयक से संपर्क करें। नमस्ते।',
    technicalDifficulty: 'क्षमा करें, तकनीकी समस्या आ रही है। हम आपको जल्द ही फिर से कॉल करेंगे। नमस्ते।',
  },
};

function say(twiml, langKey, text) {
  const { voice } = MESSAGES[langKey];
  twiml.say(voice, text);
}

function gatherSay(gather, langKey, text) {
  const { voice } = MESSAGES[langKey];
  gather.say(voice, text);
}

/**
 * Classifies a spoken response into present/absent/unclear based on simple
 * keyword matching. Speech recognition won't always return an exact "yes"
 * or "no" - people say "yeah I'll be there", "haan nikal gaya", etc. - so
 * this checks for common phrasings (in whichever language was selected)
 * rather than an exact match.
 * @param {string} speechText - raw SpeechResult text from Twilio, lowercased
 * @param {'en'|'hi'} langKey
 */
function classifySpeech(speechText, langKey) {
  if (langKey === 'hi') {
    // Covers Devanagari script (what hi-IN speech recognition normally
    // returns) as well as common Latin-script transliterations, since
    // some callers' recognized text comes back romanized.
    const affirmative = /(हाँ|हां|जी हाँ|जी हां|निकल गया|निकल गई|निकल चुका|निकल चुकी|\bhaan\b|\bha\b|\bji\b|\byes\b)/;
    const negative = /(नहीं|नही|ना|अभी नहीं|नहीं निकला|नहीं निकली|\bnahi+n?\b|\bna\b|\bno\b)/;
    if (affirmative.test(speechText)) return 'confirmed_present';
    if (negative.test(speechText)) return 'confirmed_absent';
    return 'invalid_input';
  }

  const affirmative = /\b(yes|yeah|yep|yup|sure|confirm(ed)?|left|already left|i have left|on my way|i'll be there)\b/;
  const negative = /\b(no|nope|not left|haven't left|have not left|will not|won't|wont|can't|cant|cannot|unable)\b/;

  if (affirmative.test(speechText)) return 'confirmed_present';
  if (negative.test(speechText)) return 'confirmed_absent';
  return 'invalid_input'; // recognized speech but couldn't classify it
}

/**
 * Verifies that a request to a /voice/* route actually came from Twilio,
 * using the X-Twilio-Signature header. Without this, anyone who guesses
 * your webhook URL could POST fake DTMF/speech results or fake call-status
 * events and have them recorded as real outcomes.
 *
 * Controlled by VERIFY_TWILIO_SIGNATURE in .env (default: on). Set it to
 * 'false' only for local testing behind a tunnel that rewrites the host
 * header in a way that breaks signature validation - re-enable before
 * pointing this at real staff.
 *
 * Twilio computes the signature over the exact URL Twilio itself called,
 * so PUBLIC_BASE_URL must match what's configured, and this must run
 * before any other body-parsing middleware changes req.body.
 *
 * IMPORTANT: On Twilio trial accounts, signature verification is skipped
 * for live-call-flow routes (/voice/greeting, /voice/language,
 * /voice/interpret, /voice/confirm) because Twilio doesn't reliably sign
 * requests to the Call resource's url field on trial accounts. However,
 * statusCallback (/voice/status) is still fully verified as it works
 * correctly even on trial accounts.
 */
function verifyTwilioSignature(req, res, next) {
  // Global override for local testing
  if ((process.env.VERIFY_TWILIO_SIGNATURE ?? 'true') === 'false') {
    return next();
  }

  // Check if we're on a trial account and this is a live-call-flow route
  const isTrialAccount = (process.env.IS_TRIAL_ACCOUNT ?? 'true') === 'true';
  const isLiveCallFlowRoute = ['/voice/greeting', '/voice/language', '/voice/interpret', '/voice/confirm'].includes(
    req.path
  );

  if (isTrialAccount && isLiveCallFlowRoute) {
    console.log(`[server] Trial account: skipping signature verification for ${req.path}`);
    return next();
  }

  // Full verification for statusCallback and non-trial accounts
  const signature = req.headers['x-twilio-signature'];
  const fullUrl = `${PUBLIC_BASE_URL}${req.originalUrl}`;

  const isValid = twilio.validateRequest(
    process.env.TWILIO_AUTH_TOKEN,
    signature,
    fullUrl,
    req.body
  );

  if (!isValid) {
    console.warn(
      `[server] Rejected request to ${req.originalUrl} - invalid or missing X-Twilio-Signature.\n` +
        `  Validated against: ${fullUrl}\n` +
        `  If this doesn't exactly match your current ngrok/tunnel URL, PUBLIC_BASE_URL is stale in ` +
        `this process - check .env and restart BOTH server.js AND retryScheduler.js/triggerCalls.js ` +
        `(they're separate processes and each only reads .env at their own startup, so updating one ` +
        `without the other leaves them disagreeing about the URL).`
    );
    return res.status(403).send('Invalid signature.');
  }

  next();
}

/**
 * Wraps an async Express route handler so any thrown error or rejected
 * promise inside it is caught here instead of becoming an unhandled
 * rejection that can crash the whole process (see the CRASH-SAFETY note at
 * the top of this file). On error, we still answer Twilio with valid TwiML
 * - an apology plus hangup - rather than letting the request hang until
 * Twilio times out and plays its own generic "application error" message.
 * `langKey` is read from the call context to apologize in whichever
 * language the caller picked, when available.
 */
function asyncRoute(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[server] Error handling ${req.path} (call_sid=${req.body?.CallSid}):`, err);
      try {
        const ctx = (await getCallContext(req.body?.CallSid)) || {};
        const langKey = MESSAGES[ctx.language] ? ctx.language : 'en';
        const twiml = new VoiceResponse();
        say(twiml, langKey, MESSAGES[langKey].technicalDifficulty);
        twiml.hangup();
        if (!res.headersSent) {
          res.type('text/xml').send(twiml.toString());
        }
      } catch (nestedErr) {
        // Even the fallback failed (e.g. call-context file itself is the
        // problem) - fall back to a bare, dependency-free TwiML string so
        // Twilio still gets a valid response instead of a hung connection.
        console.error('[server] Fallback error response also failed:', nestedErr);
        if (!res.headersSent) {
          res
            .type('text/xml')
            .send(
              '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, we are facing a technical issue. Goodbye.</Say><Hangup/></Response>'
            );
        }
      }
    }
  };
}

// -----------------------------------------------------------------------------
// Step 0/1: Twilio calls this first, and again each time we loop back to
// re-ask. If no language has been picked yet for this call, ask for one
// (English/Hindi) and hand off to /voice/language. Once a language is set,
// speak the reminder and accept EITHER a keypress (1/2) OR spoken yes/no in
// that language. Fully static URL - see file header for why.
// -----------------------------------------------------------------------------
app.post(
  '/voice/greeting',
  verifyTwilioSignature,
  asyncRoute(async (req, res) => {
    const callSid = req.body.CallSid;
    const ctx = (await getCallContext(callSid)) || {};
    const name = ctx.name || 'there';
    const date = ctx.date || 'the scheduled date';
    const time = ctx.time || 'the scheduled time';
    const role = ctx.role || 'staff';
    const loop = ctx.loop ?? 0;
    const langKey = MESSAGES[ctx.language] ? ctx.language : null;

    const twiml = new VoiceResponse();

    if (!langKey) {
      // No language chosen yet for this call - ask, in both languages, and
      // let /voice/language store the pick before we say anything else.
      const gather = twiml.gather({
        input: 'dtmf speech',
        numDigits: 1,
        timeout: 6,
        speechTimeout: 'auto',
        hints: 'english, hindi, one, two',
        actionOnEmptyResult: true,
        method: 'POST',
        action: `${PUBLIC_BASE_URL}/voice/language`,
      });
      gatherSay(gather, 'en', 'Hello. For English, press 1, or say English.');
      gatherSay(gather, 'hi', 'हिंदी के लिए 2 दबाएं, या हिंदी बोलें।');

      // Default to English if the caller never answers - still lets the
      // call proceed instead of dead-ending.
      twiml.redirect({ method: 'POST' }, `${PUBLIC_BASE_URL}/voice/language`);

      res.type('text/xml').send(twiml.toString());
      return;
    }

    const gather = twiml.gather({
      input: 'dtmf speech',
      numDigits: 1,
      timeout: 6,
      speechTimeout: 'auto',
      language: MESSAGES[langKey].speechLanguage,
      hints: MESSAGES[langKey].gatherHints,
      actionOnEmptyResult: true,
      method: 'POST',
      action: `${PUBLIC_BASE_URL}/voice/interpret`,
    });

    const message = MESSAGES[langKey].reminder({ name, role, time, date, loop });
    gatherSay(gather, langKey, message);

    // Fallback only reached if <Gather> itself errors before hitting the
    // action URL (rare) - normal "no input at all" cases are handled by
    // actionOnEmptyResult above and land in /voice/interpret instead.
    say(twiml, langKey, MESSAGES[langKey].couldNotProcess);
    twiml.hangup();

    res.type('text/xml').send(twiml.toString());
  })
);

// -----------------------------------------------------------------------------
// Step 1b: handles the language pick from the greeting's first gather.
// Press/say 2 or "Hindi" -> Hindi; anything else (including no input,
// unclear speech, or press/say 1) -> English. Stores the choice on the
// call context and redirects back to /voice/greeting, which will now find
// ctx.language set and move straight to the real reminder question. Fully
// static URL - see file header.
// -----------------------------------------------------------------------------
app.post(
  '/voice/language',
  verifyTwilioSignature,
  asyncRoute(async (req, res) => {
    const callSid = req.body.CallSid;
    const digits = req.body.Digits;
    const speechResult = (req.body.SpeechResult || '').toLowerCase();

    const wantsHindi =
      digits === '2' || /hindi|हिंदी|हिन्दी/.test(speechResult);

    await updateCallContext(callSid, { language: wantsHindi ? 'hi' : 'en' });

    const twiml = new VoiceResponse();
    twiml.redirect({ method: 'POST' }, `${PUBLIC_BASE_URL}/voice/greeting`);
    res.type('text/xml').send(twiml.toString());
  })
);

// -----------------------------------------------------------------------------
// Step 2: classify what was pressed/said. A clear yes/no moves to a
// read-back confirmation instead of finalizing immediately. An unclear
// response replays the question (up to IN_CALL_RETRY_LIMIT times) before
// giving up for this call attempt. Fully static URL - see file header.
// -----------------------------------------------------------------------------
app.post(
  '/voice/interpret',
  verifyTwilioSignature,
  asyncRoute(async (req, res) => {
    const callSid = req.body.CallSid;
    const toNumber = req.body.To;
    const ctx = (await getCallContext(callSid)) || {};
    const { name = '', date = '', time = '' } = ctx;
    const langKey = MESSAGES[ctx.language] ? ctx.language : 'en';
    const loop = ctx.loop ?? 0;
    const digits = req.body.Digits;
    const speechResult = req.body.SpeechResult;

    let provisional = 'no_response';
    let inputMethod = 'none';

    if (digits) {
      inputMethod = 'dtmf';
      if (digits === '1') provisional = 'confirmed_present';
      else if (digits === '2') provisional = 'confirmed_absent';
      else provisional = 'invalid_input';
    } else if (speechResult) {
      inputMethod = 'speech';
      provisional = classifySpeech(speechResult.trim().toLowerCase(), langKey);
    }

    console.log(
      `[voice] ${name} (${toNumber}) via ${inputMethod} [${langKey}]: ` +
        `"${digits ?? speechResult ?? '(none)'}" -> provisional ${provisional} ` +
        `(call_sid=${callSid}, loop=${loop})`
    );

    const twiml = new VoiceResponse();

    if (provisional === 'confirmed_present' || provisional === 'confirmed_absent') {
      // We understood something - read it back before treating it as final.
      await updateCallContext(callSid, { provisional });

      const readBack = MESSAGES[langKey].readBack(provisional);

      const gather = twiml.gather({
        input: 'dtmf',
        numDigits: 1,
        timeout: 6,
        actionOnEmptyResult: true,
        method: 'POST',
        action: `${PUBLIC_BASE_URL}/voice/confirm`,
      });

      gatherSay(gather, langKey, MESSAGES[langKey].confirmPrompt(readBack));

      say(twiml, langKey, MESSAGES[langKey].couldNotConfirmGather);
      twiml.hangup();
    } else if (loop < IN_CALL_RETRY_LIMIT) {
      // Didn't understand at all - replay the question rather than guessing.
      await updateCallContext(callSid, { loop: loop + 1 });
      twiml.redirect({ method: 'POST' }, `${PUBLIC_BASE_URL}/voice/greeting`);
    } else {
      // Out of in-call retries. Log as unconfirmed for THIS call attempt -
      // retryScheduler.js will place a brand new call later if attempts remain.
      await finalizeOutcome({
        callSid,
        toNumber,
        name,
        date,
        time,
        language: langKey,
        confirmation: provisional, // 'invalid_input' or 'no_response'
        inputMethod,
        digits,
        speechTranscript: speechResult,
      });

      say(twiml, langKey, MESSAGES[langKey].gaveUpUnderstanding);
      twiml.hangup();
    }

    res.type('text/xml').send(twiml.toString());
  })
);

// -----------------------------------------------------------------------------
// Step 3: read-back confirmation. Press 1 = "yes that's what I meant"
// (finalize). Press 2 or anything else = try the whole question again, up
// to IN_CALL_RETRY_LIMIT times. Fully static URL - see file header.
// -----------------------------------------------------------------------------
app.post(
  '/voice/confirm',
  verifyTwilioSignature,
  asyncRoute(async (req, res) => {
    const callSid = req.body.CallSid;
    const toNumber = req.body.To;
    const ctx = (await getCallContext(callSid)) || {};
    const { name = '', date = '', time = '', provisional = '' } = ctx;
    const langKey = MESSAGES[ctx.language] ? ctx.language : 'en';
    const loop = ctx.loop ?? 0;
    const digits = req.body.Digits;

    const twiml = new VoiceResponse();

    if (digits === '1') {
      // Confirmed correct - this is now final.
      await finalizeOutcome({
        callSid,
        toNumber,
        name,
        date,
        time,
        language: langKey,
        confirmation: provisional, // 'confirmed_present' or 'confirmed_absent'
        inputMethod: 'read_back_confirmed',
        digits,
        speechTranscript: null,
      });

      say(
        twiml,
        langKey,
        provisional === 'confirmed_present' ? MESSAGES[langKey].thanksPresent : MESSAGES[langKey].thanksAbsent
      );
      twiml.hangup();
    } else if (loop < IN_CALL_RETRY_LIMIT) {
      // Not confirmed (pressed 2, pressed something else, or said nothing) -
      // ask the original question again rather than assume anything.
      await updateCallContext(callSid, { loop: loop + 1 });
      twiml.redirect({ method: 'POST' }, `${PUBLIC_BASE_URL}/voice/greeting`);
    } else {
      // Ran out of in-call retries without a confirmed reading.
      await finalizeOutcome({
        callSid,
        toNumber,
        name,
        date,
        time,
        language: langKey,
        confirmation: 'invalid_input',
        inputMethod: 'read_back_unconfirmed',
        digits,
        speechTranscript: null,
      });

      say(twiml, langKey, MESSAGES[langKey].gaveUpConfirming);
      twiml.hangup();
    }

    res.type('text/xml').send(twiml.toString());
  })
);

// -----------------------------------------------------------------------------
// Carrier-level status events - catches calls that never connected at all
// (no-answer, busy, failed) so those are also recorded in the call-state
// store and will be retried by the scheduler like any other non-final
// outcome. Always cleans up that call's context once it's truly over,
// since a call that never reaches /voice/interpret or /voice/confirm
// (e.g. no-answer) would otherwise leave its context behind forever.
// -----------------------------------------------------------------------------
app.post(
  '/voice/status',
  verifyTwilioSignature,
  asyncRoute(async (req, res) => {
    const { CallSid, CallStatus, To } = req.body;

    console.log(`[voice-status] ${To} -> ${CallStatus} (call_sid=${CallSid})`);

    if (CallStatus && CallStatus !== 'completed') {
      const outcome = `carrier_${CallStatus}`; // e.g. carrier_no-answer, carrier_busy, carrier_failed

      await appendConfirmationLog({
        received_at: new Date().toISOString(),
        call_sid: CallSid,
        phone: To,
        confirmation: outcome,
      });

      await recordOutcome(To, outcome, MAX_CALL_ATTEMPTS);
    }

    await deleteCallContext(CallSid);

    res.sendStatus(200);
  })
);

app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));

app.listen(PORT, () => {
  console.log(`[server] Webhook server listening on port ${PORT}`);
  console.log(`[server] TwiML entry point: http://localhost:${PORT}/voice/greeting`);
});