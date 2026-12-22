// scraper.js
// -----------------------------------------------------------------------------
// Logs into manpowerX.co.in and, for every project in the Project List,
// visits TWO pages and merges the results (matched by email):
//
//   1. "Assign Manpower" (the Assign button, Assign To column) - has the
//      SCHEDULED reporting time, which only this page provides.
//   2. "Attendance" (the eye/view icon, Action column) - has the staff
//      name, role, email and phone number.
//
// NOTE: an earlier version of this scraper assumed the Attendance page's
// "Punch In" column was the reporting time, and also pulled a venue
// address from that same page. Both were wrong / unnecessary - Punch In is
// an actual arrival time, not the scheduled reporting time, and the venue
// address isn't used anywhere. Reporting time now comes exclusively from
// the Assign Manpower page, and venue/punch-in are no longer scraped.
//
// TEST MODE
// ---------
// Set TEST_MODE=true in .env to restrict scraping to a single exam (by
// exam name, TEST_EXAM_NAME, default 'SSC') - useful for a safe end-to-end
// test before pointing this at the full roster. While TEST_MODE is on:
//   - the project-list date filter (must start today) is bypassed, so a
//     test project doesn't need to actually be scheduled for today
//   - every matched record's phone number is swapped for
//     TEST_OVERRIDE_PHONE (a Twilio-verified number), and the real
//     scraped number is logged to the console instead of being dialed
// Flip TEST_MODE=false to process every project instead, with no swapped
// phone numbers and no date bypass. No code changes needed either way.
// -----------------------------------------------------------------------------

import { chromium } from 'playwright';
import 'dotenv/config';

const {
  MANPOWERX_LOGIN_URL,
  MANPOWERX_USERNAME,
  MANPOWERX_PASSWORD,
  HEADLESS,
} = process.env;

export const TEST_MODE = (process.env.TEST_MODE ?? 'false') === 'true';

// TEST_MODE only turns on with the exact lowercase string 'true' - anything
// else (True, TRUE, yes, 1, ...) silently evaluates to false and the
// scraper runs in full production mode instead. This has bitten real runs
// before, so flag it loudly rather than staying quiet about it.
if (process.env.TEST_MODE && process.env.TEST_MODE !== 'true' && process.env.TEST_MODE !== 'false') {
  console.warn(
    `[scraper] WARNING: TEST_MODE is set to "${process.env.TEST_MODE}" in .env, which is not ` +
      `exactly "true" - TEST_MODE is currently OFF and this run will scrape and call for real. ` +
      `Use TEST_MODE=true (all lowercase) if that wasn't intended.`
  );
}

// Only used while TEST_MODE=true. Defaults to your verified Twilio number
// so testing works out of the box, but can be overridden in .env.
const DEFAULT_TEST_OVERRIDE_PHONE = '+917042712128';
export const TEST_OVERRIDE_PHONE = process.env.TEST_OVERRIDE_PHONE || DEFAULT_TEST_OVERRIDE_PHONE;

// Only used while TEST_MODE=true - restricts scraping to exams whose Exam
// Name matches this (case-insensitive), instead of scraping everything.
const TEST_EXAM_NAME = (process.env.TEST_EXAM_NAME || 'SSC').trim().toLowerCase();

function normalizeHeader(text) {
  return (text || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function assertHeader(headers, index, expectedSubstring, tableName) {
  const actual = headers[index] || '';
  if (!actual.includes(expectedSubstring)) {
    console.warn(
      `[scraper] WARNING: expected column ${index} of "${tableName}" to contain ` +
        `"${expectedSubstring}" but found "${actual}". Column order may have changed.`
    );
  }
}

function parseNameEmailCell(text) {
  const match = (text || '').match(/^(.*?)\s*\(([^)]+)\)\s*$/s);
  if (match) return { name: match[1].trim(), email: match[2].trim() };
  return { name: (text || '').trim(), email: null };
}

function parseNameRoleCell(text) {
  const lines = (text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const name = lines[0] || '';
  const roleMatch = (lines[1] || '').match(/\(([^)]+)\)/);
  const role = roleMatch ? roleMatch[1].trim() : (lines[1] || '').trim();
  return { name, role };
}

function parseEmailPhoneCell(text) {
  const lines = (text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const email = lines[0] || '';
  const phoneMatch = (lines[1] || '').match(/\(([^)]+)\)/);
  const phoneRaw = phoneMatch ? phoneMatch[1].trim() : (lines[1] || '').trim();
  return { email, phoneRaw };
}

function normalizePhone(rawPhone) {
  let phone = (rawPhone || '').replace(/[^\d+]/g, '');
  if (phone && !phone.startsWith('+')) {
    phone = phone.length === 10 ? `+91${phone}` : `+${phone}`;
  }
  return phone;
}

function emailKey(email) {
  return (email || '').trim().toLowerCase();
}

/**
 * Checks if a given date string (e.g., "2024-09-15") matches today's date.
 * @param {string} dateStr The date string to check.
 * @returns {boolean}
 */
export function isToday(dateStr) {
  if (!dateStr) return false;
  try {
    const date = new Date(dateStr);
    const today = new Date();
    return (
      date.getFullYear() === today.getFullYear() &&
      date.getMonth() === today.getMonth() &&
      date.getDate() === today.getDate()
    );
  } catch {
    return false;
  }
}

/**
 * Scrapes the Attendance page: staff name, role, email and phone number.
 * No longer pulls "Punch In" (actual arrival time, not the scheduled
 * reporting time) or the venue/location column - neither is used anymore.
 */
async function scrapeAttendanceTable(page) {
  const headers = (await page.$$eval('table thead th', (ths) => ths.map((th) => th.textContent || ''))).map(
    normalizeHeader
  );
  assertHeader(headers, 1, 'manpower name', 'Attendance');
  assertHeader(headers, 3, 'email', 'Attendance');

  const rows = await page.$$eval('table tbody tr', (trs) =>
    trs.map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => (td.innerText || td.textContent || '').trim()))
  );

  return rows
    .filter((cells) => cells.length >= 4)
    .map((cells) => {
      const { name, role } = parseNameRoleCell(cells[1]);
      const { email, phoneRaw } = parseEmailPhoneCell(cells[3]);
      return {
        staff_name: name,
        staff_role: role,
        staff_email: email,
        phone: normalizePhone(phoneRaw),
      };
    });
}

/**
 * Scrapes the Assign Manpower page: staff name/email and the SCHEDULED
 * reporting time. This is the only page that has the scheduled time (the
 * Attendance page's "Punch In" is an actual arrival timestamp, not this).
 *
 * Confirmed columns (checkbox column counts as index 0):
 *   0 checkbox | 1 ID | 2 Exam Name | 3 Manpower Name (as "Name (email)")
 *   | 4 Role | 5 Reporting Time From | 6 Reporting Time To
 *   | 7 Exam Duration/Shift | 8 Date | 9 Status
 * "Reporting Time From" (5) is used as the reporting time read out on the
 * call - "Reporting Time To" (6) isn't currently used anywhere.
 */
async function scrapeAssignManpowerTable(page) {
  const NAME_EMAIL_COL = 3; // "Manpower Name" - formatted as "Name (email)"
  const REPORTING_TIME_COL = 5; // "Reporting Time From"

  const headers = (await page.$$eval('table thead th', (ths) => ths.map((th) => th.textContent || ''))).map(
    normalizeHeader
  );
  assertHeader(headers, NAME_EMAIL_COL, 'name', 'Assign Manpower');
  assertHeader(headers, REPORTING_TIME_COL, 'report', 'Assign Manpower');

  const rows = await page.$$eval('table tbody tr', (trs) =>
    trs.map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => (td.innerText || td.textContent || '').trim()))
  );

  return rows
    .filter((cells) => cells.length > Math.max(NAME_EMAIL_COL, REPORTING_TIME_COL))
    .map((cells) => {
      const { name, email } = parseNameEmailCell(cells[NAME_EMAIL_COL]);
      return {
        staff_name: name,
        staff_email: email,
        reporting_time: cells[REPORTING_TIME_COL],
      };
    })
    .filter((r) => r.staff_email);
}

/**
 * Attempts to click a "next page" pagination control on the Project List.
 * Tries several common markup patterns since the exact one hasn't been
 * confirmed from a screenshot yet. Returns false (and logs a warning) if
 * none match - in that case only the current page gets scraped.
 * TODO_SELECTOR: if this warns, inspect the pagination controls at the
 * bottom of Project List and add/replace the right selector here.
 */
async function goToNextProjectPage(page) {
  const candidateSelectors = [
    '.paginate_button.next:not(.disabled)',
    'li.next:not(.disabled) a',
    'a[aria-label="Next"]',
    'button[aria-label="Next"]',
  ];

  for (const selector of candidateSelectors) {
    const btn = page.locator(selector).first();
    if ((await btn.count()) > 0) {
      const isDisabled = await btn
        .evaluate(
          (el) =>
            el.classList?.contains('disabled') ||
            el.getAttribute('aria-disabled') === 'true' ||
            el.disabled === true
        )
        .catch(() => false);
      if (isDisabled) return false;

      await btn.click();
      await page.waitForLoadState('networkidle');
      return true;
    }
  }

  console.warn(
    '[scraper] Could not find a "next page" control with known selectors - ' +
      'only the current Project List page will be scraped.'
  );
  return false;
}

/**
 * Launches a browser, logs in, and walks the Project List (paginated),
 * scraping and merging Assign Manpower + Attendance data for each project.
 *
 * In TEST_MODE, only exams whose Exam Name matches TEST_EXAM_NAME are
 * processed, the project-list date filter is bypassed, and every matched
 * record's phone number is swapped for TEST_OVERRIDE_PHONE.
 * @returns {Promise<Array<object>>}
 */
export async function scrapeStaffList() {
  if (!MANPOWERX_LOGIN_URL || !MANPOWERX_USERNAME || !MANPOWERX_PASSWORD) {
    throw new Error(
      'Missing MANPOWERX_LOGIN_URL, MANPOWERX_USERNAME, or MANPOWERX_PASSWORD in .env file.'
    );
  }

  if (TEST_MODE) {
    console.log(
      `[scraper] TEST_MODE is ON - only scraping exams named "${TEST_EXAM_NAME}" ` +
        `(set TEST_EXAM_NAME in .env to change this), and skipping the "start date ` +
        `must be today" filter. Every matched staff member's phone number will be ` +
        `redirected to TEST_OVERRIDE_PHONE (${TEST_OVERRIDE_PHONE}) instead of being ` +
        `called for real. Set TEST_MODE=false in .env to scrape everything for real.`
    );
  }

  console.log('[scraper] Launching browser...');
  const browser = await chromium.launch({
    headless: HEADLESS !== 'false',
  });
  const context = await browser.newContext();
  const page = await context.newPage();

  try {
    // --- 1. Log in (kept as-is - you confirmed this part works) ---
    console.log(`[scraper] Navigating to login page: ${MANPOWERX_LOGIN_URL}`);
    await page.goto(MANPOWERX_LOGIN_URL);

    await page.fill('input[id="email"]', MANPOWERX_USERNAME);
    await page.fill('input[id="loginPassword"]', MANPOWERX_PASSWORD);
    await page.click('button[id="loginBtn"]');
    await page.waitForLoadState('networkidle');
    console.log('[scraper] Login successful.');

    // --- 2. Go to Project List via the sidebar ---
    await page.getByText('Project List', { exact: true }).click();
    await page.waitForLoadState('networkidle');
    console.log('[scraper] On Project List page.');

    // Project List columns confirmed from screenshot:
    // 0 ID | 1 Client Name | 2 Exam Name | 3 Start/End Date | 4 Day/Shifts
    // | 5 Total Center | 6 Total Manpower | 7 Status | 8 Assign To | 9 Action
    const PROJECT_ROW_SELECTOR = 'table tbody tr';
    const ASSIGN_TO_COL = 8; // "Assign" button -> Assign Manpower page (reporting time)
    const ACTION_COL = 9; // eye icon -> Attendance page (name/role/email/phone)

    const allStaff = [];
    let foundTestExam = false;

    // --- MODIFIED: Process only the first page of the Project List ---
    console.log('[scraper] Reading first page of Project List...');
    const rowCount = await page.locator(PROJECT_ROW_SELECTOR).count();

    for (let i = 0; i < rowCount; i++) {
      // Re-locate fresh each iteration - navigating away and back can
      // otherwise leave stale references.
      const row = page.locator(PROJECT_ROW_SELECTOR).nth(i);
      const cells = row.locator('td');

      const clientName = (await cells.nth(1).innerText()).trim();
      const examName = (await cells.nth(2).innerText()).trim();
      const dateRange = (await cells.nth(3).innerText()).trim();

      // --- ADDED: Skip any project named "MOCK" ---
      if (examName.trim().toLowerCase() === 'mock') {
        console.log(`[scraper] Skipping project "${examName}" because it is on the exclusion list.`);
        continue;
      }

      const startDate = dateRange.split('/')[0].trim();

      if (TEST_MODE) {
        // While testing, only process the exam we're targeting - and
        // don't require it to actually be scheduled for today, since a
        // convenient test record may have any real date on it.
        if (examName.trim().toLowerCase() !== TEST_EXAM_NAME) continue;
        foundTestExam = true;
      } else if (!isToday(startDate)) {
        // In production, only ever call for exams happening today.
        console.log(
          `[scraper] Skipping project "${examName}" because its start date (${startDate}) is not today.`
        );
        continue;
      }

      // OPTIONAL: skip projects by status. Uncomment and adjust:
      // const status = (await cells.nth(7).innerText()).trim();
      // if (status.toLowerCase() === 'completed') continue;

      console.log(`[scraper] Processing project: ${clientName} - ${examName}...`);

      // --- 3a. Scrape the Assign Manpower page (scheduled reporting time) ---
      const assignRow = page.locator(PROJECT_ROW_SELECTOR).nth(i);
      await assignRow.locator('td').nth(ASSIGN_TO_COL).locator('a, button').first().click();
      await page.waitForLoadState('networkidle', { timeout: 15000 });
      const assignRows = await scrapeAssignManpowerTable(page);
      await page.goBack();
      await page.waitForLoadState('networkidle');

      const reportingTimeByEmail = new Map();
      for (const a of assignRows) {
        reportingTimeByEmail.set(emailKey(a.staff_email), a.reporting_time);
      }

      // --- 3b. Scrape the Attendance page (name/role/email/phone) ---
      const freshRow = page.locator(PROJECT_ROW_SELECTOR).nth(i);
      await freshRow.locator('td').nth(ACTION_COL).locator('a, button').first().click();
      await page.waitForLoadState('networkidle', { timeout: 15000 });
      const attendanceRows = await scrapeAttendanceTable(page);
      await page.goBack();
      await page.waitForLoadState('networkidle');

      // --- 3c. Merge the two, matched by email ---
      for (const staff of attendanceRows) {
        const reportingTime = reportingTimeByEmail.get(emailKey(staff.staff_email));
        if (!reportingTime) {
          console.warn(
            `[scraper] No Assign Manpower match (by email) for ${staff.staff_name} ` +
              `<${staff.staff_email}> - reporting_time will be blank.`
          );
        }

        const scrapedPhone = staff.phone;

        allStaff.push({
          ...staff, // staff_name, staff_role, staff_email
          exam_date: startDate,
          exam_name: examName,
          reporting_time: reportingTime || '',
          client_name: clientName,
          // The real scraped number, kept around purely so callManager.js
          // can log what it WOULD have dialed in production while
          // TEST_MODE actually calls TEST_OVERRIDE_PHONE below.
          scraped_phone: scrapedPhone,
          phone: TEST_MODE ? TEST_OVERRIDE_PHONE : scrapedPhone,
        });
      }

      // If in test mode, stop after finding and processing the target exam.
      if (TEST_MODE && foundTestExam) {
        console.log('[scraper] TEST_MODE: target exam processed, stopping.');
        break;
      }
    }

    const validStaff = allStaff.filter((s) => s.phone && s.staff_name);
    console.log(
      `[scraper] Collected ${validStaff.length} valid staff record(s) ` +
        `(of ${allStaff.length} total).`
    );
    return validStaff;
  } catch (error) {
    console.error('[scraper] An error occurred during scraping:', error);
    const screenshotPath = `./logs/scraper-error-${Date.now()}.png`;
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.error(`[scraper] Screenshot saved to ${screenshotPath}`);
    throw error;
  } finally {
    await browser.close();
    console.log('[scraper] Browser closed.');
  }
}