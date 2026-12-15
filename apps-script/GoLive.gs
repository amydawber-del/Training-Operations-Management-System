// ================================================================
// GOLIVE.gs   one-off setup and test functions. Run them from the
// Apps Script editor (pick the function name, press Run, then read
// View > Logs / Execution log). Nothing here is reachable from the web.
// ================================================================

// ----------------------------------------------------------------
// 1. CHECK THE USERS SHEET BEFORE GO-LIVE
// Everyone who should use the dashboard needs their Google sign-in email
// in the Email column, because that is how the backend recognises them.
// ----------------------------------------------------------------
function auditUsersEmails() {
  const values = _namedSheet(SHEET_NAMES.USERS).getDataRange().getValues();
  const seen = {};
  const missing = [], badDomain = [], dupes = [], ok = [];
  for (let i = HEADER_ROWS; i < values.length; i++) {
    const r = values[i];
    const id = String(r[UCOL.USER_ID] || '').trim();
    if (!id || !_bool(r[UCOL.ACTIVE])) continue;
    const name = [r[UCOL.FIRST_NAME], r[UCOL.LAST_NAME]].join(' ').trim();
    const email = String(r[UCOL.EMAIL] || '').trim().toLowerCase();
    if (!email) { missing.push(name); continue; }
    if (!/^[^@\s]+@(street\.co\.uk|agentsoftware\.net)$/.test(email)) { badDomain.push(name + ' (' + email + ')'); continue; }
    if (seen[email]) { dupes.push(name + ' and ' + seen[email] + ' share ' + email); continue; }
    seen[email] = name;
    ok.push(name);
  }
  console.log('Active users with a good email: ' + ok.length);
  console.log('NO EMAIL (they could not sign in): ' + (missing.join(', ') || 'none'));
  console.log('Email not street.co.uk / agentsoftware.net: ' + (badDomain.join(', ') || 'none'));
  console.log('Duplicate emails: ' + (dupes.join(' | ') || 'none'));
}

// ----------------------------------------------------------------
// 2. WIPE EVERY PIN  (run once, straight after deploying the new version)
// The leaked PINs are no longer used for anything (the quiz is gone and the
// dashboard and TilTracker use Google sign-in), so this simply deletes them
// from the Users sheet PIN column, for everyone.
// ----------------------------------------------------------------
function clearAllPins() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = _namedSheet(SHEET_NAMES.USERS);
    const lastRow = sheet.getLastRow();
    if (lastRow <= HEADER_ROWS) return;
    const n = lastRow - HEADER_ROWS;
    sheet.getRange(HEADER_ROWS + 1, UCOL.PIN + 1, n, 1).setValues(new Array(n).fill(['']));
    SpreadsheetApp.flush();
    _invalidateUserCache_();
    console.log('PIN column cleared for ' + n + ' rows.');
  } finally {
    lock.releaseLock();
  }
}

// ----------------------------------------------------------------
// 3. TEST A REAL SIGN-IN TOKEN INSIDE APPS SCRIPT
// How:
//   a) Sign in to the dashboard in Chrome. Open DevTools > Console and run:
//        firebase.auth().currentUser.getIdToken(true).then(t => console.log(t))
//      (if that says firebase is not defined, tell me and I will give you the right line)
//   b) Paste the token between the quotes below, Run testTokenVerification,
//      read the Execution log, then DELETE the token from this file.
//   c) Run it again about an hour later with the same token: it must now fail with "Token expired".
// The token is only logged as pass/fail, never printed.
// ----------------------------------------------------------------
function testTokenVerification() {
  const TOKEN = 'PASTE_A_FRESH_ID_TOKEN_HERE';

  function attempt(label, token, expectOk) {
    let result;
    try {
      const id = verifyFirebaseIdToken_(token);
      result = { ok: true, detail: 'accepted as ' + id.email };
    } catch (err) {
      result = { ok: false, detail: err.name + ': ' + err.message };
    }
    const pass = result.ok === expectOk;
    console.log((pass ? 'PASS  ' : 'FAIL  ') + label + '  ->  ' + result.detail);
    return result;
  }

  const parts = TOKEN.split('.');
  if (parts.length !== 3) { console.log('Paste a real token into TOKEN first.'); return; }

  const payload = JSON.parse(b64urlToString_(parts[1]));
  const minsLeft = Math.round((payload.exp * 1000 - Date.now()) / 60000);
  console.log('Token has ' + minsLeft + ' minute(s) left. ' + (minsLeft > 0 ? 'Expect the first line to PASS.' : 'It has expired, so expect "Token expired".'));

  attempt('1. the real token', TOKEN, minsLeft > 0);

  const tamperedPayload = Object.assign({}, payload, { email: 'someone.else@street.co.uk' });
  const p2 = Utilities.base64EncodeWebSafe(JSON.stringify(tamperedPayload)).replace(/=+$/, '');
  attempt('2. payload changed (different email)', parts[0] + '.' + p2 + '.' + parts[2], false);

  const s = parts[2];
  const flipped = s.slice(0, 100) + (s.charAt(100) === 'A' ? 'B' : 'A') + s.slice(101);
  attempt('3. signature altered', parts[0] + '.' + parts[1] + '.' + flipped, false);

  attempt('4. no signature', parts[0] + '.' + parts[1] + '.', false);
  attempt('5. nonsense', 'not-a-token', false);

  if (minsLeft > 0) {
    const id = verifyFirebaseIdToken_(TOKEN);
    const user = _findUserByEmail_(id.email);
    console.log('Users sheet match: ' + (user ? 'role "' + user.role + '"' : 'NO ACTIVE ROW FOR THIS EMAIL (they would be refused)'));
  }
}

// ----------------------------------------------------------------
// 4. CHECK THE SECRETS ARE SET (run before deploying)
// The Slack webhook and HubSpot token no longer live in the code. They are
// read from Project Settings > Script properties. This tells you which are missing.
// ----------------------------------------------------------------
function checkSecretsConfigured() {
  const props = PropertiesService.getScriptProperties();
  ['SLACK_WEBHOOK', 'HUBSPOT_TOKEN', 'SLACK_BOT_TOKEN'].forEach(function (k) {
    console.log(k + ': ' + (props.getProperty(k) ? 'set' : 'MISSING'));
  });
}
