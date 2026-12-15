// ================================================================
// AUTH.gs   (replaces the old Auth.gs completely)
//
// This is the single front door. doGet in Code.gs calls _gate() before
// ANY action runs. Nothing is allowed unless it is listed in POLICY
// below (default deny).
//
//   open    : no sign-in (the public request form and menu)
//   (rest)  : needs a valid Google/Firebase sign-in, the person must be
//             an ACTIVE row in the Users sheet (matched on email), and
//             their role must be allowed to do that action.
//
// There is deliberately NO "turn it all off" switch any more.
// ================================================================

const FB_PROJECT_ID         = 'training-operations-dashboard';
const FB_CERTS_URL          = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const ALLOWED_EMAIL_DOMAINS = ['street.co.uk', 'agentsoftware.net'];
const CERT_CACHE_KEY        = 'fb_certs_v1';
const CLOCK_SKEW_SECS       = 60;
const USER_CACHE_KEY        = 'auth_users_v1';
const USER_CACHE_SECS       = 60;   // role / deactivation changes take effect within a minute
const HONOUR_CUSTOM_PERMS   = true; // per-person overrides set on the dashboard's Manage Users screen

// Set for the duration of one request by doGet.
var _CTX = null;

// ----------------------------------------------------------------
// ROLE RULES  (from your table). Permission -> roles allowed.
// ----------------------------------------------------------------
const PERMISSION_ROLES = {
  assignTrainer : ['admin', 'trainer'],
  confirmBooking: ['admin', 'trainer'],
  editBooking   : ['admin', 'manager', 'trainer'],
  cancelBooking : ['admin', 'trainer'],
  manageUsers   : ['admin'],
  addNotes      : ['admin', 'manager', 'trainer'],
};

const ALL_ROLES   = ['admin', 'manager', 'trainer', 'viewer'];
const STAFF_ROLES = ['admin', 'manager', 'trainer'];   // everyone except viewers
const APPROVERS   = ['admin', 'manager'];

// ----------------------------------------------------------------
// ACTION POLICY. Anything not listed here is refused.
//   roles : roles that may call it
//   perm  : a permission from PERMISSION_ROLES (honours per-person overrides)
//   rule  : extra server-side checks / identity stamping (see _applyRule_)
// ----------------------------------------------------------------
const POLICY = {
  // ---- open by design (no sign-in) ----
  ping              : { access: 'open' },
  submitRequest     : { access: 'open', rule: 'throttleSubmit' },
  getTrainingMenu   : { access: 'open' },
  getDepartments    : { access: 'open' },
  getTrainingTypes  : { access: 'open' },
  getAgenda         : { access: 'open' },

  // ---- dashboard: read ----
  getData           : { roles: ALL_ROLES },
  getNotes          : { roles: ALL_ROLES },
  getCalendarEvents : { roles: ALL_ROLES },
  getPermissions    : { roles: ALL_ROLES },
  getUsers          : { roles: ALL_ROLES },
  getIcs            : { roles: ALL_ROLES },
  getTrainerLocations: { roles: STAFF_ROLES },
  geocodeAddress    : { roles: STAFF_ROLES },

  // ---- dashboard: write ----
  assign            : { rule: 'assign' },
  saveNote          : { perm: 'addNotes', rule: 'stamp' },
  logActivity       : { roles: ALL_ROLES, rule: 'stamp' },
  updateLastActive  : { roles: ALL_ROLES, rule: 'ownLastActive' },
  notifyCancellation: { perm: 'cancelBooking', rule: 'cancelNotify' },

  // ---- dashboard: admin ----
  saveUser          : { perm: 'manageUsers' },
  removeUser        : { perm: 'manageUsers' },
  addDepartment     : { perm: 'manageUsers' },

  // ---- TiL tracker ----
  getTilLog         : { roles: STAFF_ROLES, rule: 'til' },
  saveTilEntry      : { roles: STAFF_ROLES, rule: 'til' },
  deleteTilEntry    : { roles: STAFF_ROLES, rule: 'til' },
  approveTilEntry   : { roles: APPROVERS,   rule: 'til' },
  notifyTilEmail    : { roles: STAFF_ROLES, rule: 'til' },
};

// ================================================================
// THE GATE
// Returns { ok:true, ctx } to carry on, or { ok:false, response } to stop.
// ================================================================
function _gate(e, action) {
  const policy = POLICY[action];
  if (!policy) return _deny_('NOT_FOUND', 'Unknown action.');
  if (policy.access === 'open') {
    if (policy.rule === 'throttleSubmit') {
      // The public request form: stop floods and spam. Max 5 per email address and 60 in total per hour.
      const em = String(((e && e.parameter) || {}).email || '').trim().toLowerCase().slice(0, 120);
      if (!_rateLimitOk_('submit_all', 60, 3600) || (em && !_rateLimitOk_('submit_' + _hash16_(em), 5, 3600))) {
        return _deny_('RATE_LIMIT', 'Too many requests have been sent. Please try again in a little while, or email the training team.', {});
      }
    }
    return { ok: true, ctx: null };
  }

  const p = (e && e.parameter) || {};

  let ident;
  try {
    ident = verifyFirebaseIdToken_(p.idToken);
  } catch (err) {
    if (err.name === 'AuthError') {
      console.warn('[auth] refused (' + action + '): ' + err.message);   // reason only, never the token
      return _deny_('SIGN_IN', 'Please sign in with your Google account.', { authRequired: true });
    }
    console.error('[auth] check failed: ' + err.message);
    return _deny_('AUTH_UNAVAILABLE', 'Sign-in could not be checked right now. Please try again.', { authRequired: true });
  }

  const user = _findUserByEmail_(ident.email);
  if (!user) {
    console.warn('[auth] no single active Users row for ' + ident.email + ' (' + action + ')');
    return _deny_('NO_ACCESS',
      "Your Google account isn't set up for the dashboard yet. Ask an admin to add your email to your user record.",
      { authRequired: true });
  }

  let allowed = true;
  if (policy.roles) allowed = policy.roles.indexOf(user.role) !== -1;
  if (policy.perm)  allowed = _hasPerm_(user, policy.perm);
  if (!allowed) return _deny_('FORBIDDEN', "You don't have permission to do that.", { forbidden: true });

  if (policy.rule) {
    const denied = _applyRule_(policy.rule, e, action, user);
    if (denied) return denied;
  }
  return { ok: true, ctx: { user: user, email: ident.email } };
}

function _deny_(code, message, extra) {
  return { ok: false, response: Object.assign({ success: false, code: code, error: message }, extra || {}) };
}

function _hasPerm_(user, key) {
  if (HONOUR_CUSTOM_PERMS && user.custom && typeof user.custom[key] === 'boolean') return user.custom[key];
  return (PERMISSION_ROLES[key] || []).indexOf(user.role) !== -1;
}

// ================================================================
// EXTRA RULES (run only after sign-in and the role check have passed)
// They also overwrite client-supplied "who did this" fields with the
// verified identity, so the activity log and notes cannot be forged.
// ================================================================
function _applyRule_(rule, e, action, user) {
  const p = e.parameter;

  if (rule === 'stamp') {
    if (action === 'logActivity') { p.user = user.name; p.userRole = user.role; }
    if (action === 'saveNote')    { p.author = user.name; p.userRole = user.role; }
    return null;
  }

  if (rule === 'ownLastActive') {
    p.userId = user.id;                 // you can only stamp your own record
    return null;
  }

  if (rule === 'cancelNotify') {
    if (String(p.slackMessage || '').length > 3000 || String(p.ticketSubject || '').length > 300 || String(p.ticketContent || '').length > 8000) {
      return _deny_('FORBIDDEN', 'That message is too long.', { forbidden: true });
    }
    if (!_rateLimitOk_('cancel_' + user.id, 30, 3600)) return _deny_('RATE_LIMIT', 'Too many requests. Please try again later.', {});
    return null;
  }

  if (rule === 'assign') return _applyAssignRule_(e, user);
  if (rule === 'til')    return _applyTilRule_(e, action, user);
  return _deny_('FORBIDDEN', "You don't have permission to do that.", { forbidden: true });
}

// "assign" is one action that covers assign / confirm / edit / cancel.
// What the caller needs depends on what they are changing.
function _applyAssignRule_(e, user) {
  const p = e.parameter;
  const rowNum = parseInt(p.row, 10);
  let prevStatus = '', prevTrainer = '';
  if (rowNum && rowNum >= 2) {
    const sheet = _dataSheet();
    if (rowNum <= sheet.getLastRow()) {
      prevStatus  = String(sheet.getRange(rowNum, COL.STATUS  + 1).getValue() || '').trim();
      prevTrainer = String(sheet.getRange(rowNum, COL.TRAINER + 1).getValue() || '').trim();
    }
  }

  const need = {};
  let adminOnly = false;
  const st = String(p.status || '').trim();
  if (st === 'Cancelled')    need.cancelBooking = true;
  else if (st === 'Booked')  need[prevStatus === 'Booked' ? 'editBooking' : 'confirmBooking'] = true;
  else if (st === 'Pending') need.assignTrainer = true;
  else if (st !== '')        adminOnly = true;            // any other status value: admin only

  if (p.trainer !== undefined && String(p.trainer).trim() !== prevTrainer) need.assignTrainer = true;
  if (p.cancelledBy || p.cancelReason) need.cancelBooking = true;
  if (Object.keys(need).length === 0) need.editBooking = true;   // plain field edits

  if (adminOnly && user.role !== 'admin') {
    return _deny_('FORBIDDEN', "You don't have permission to do that.", { forbidden: true });
  }
  const missing = Object.keys(need).filter(function (k) { return !_hasPerm_(user, k); });
  if (missing.length) {
    return _deny_('FORBIDDEN', "You don't have permission to do that.", { forbidden: true });
  }
  p.by = user.name;                      // who made the change, as verified
  return null;
}

function _applyTilRule_(e, action, user) {
  const p = e.parameter;
  const isApprover = APPROVERS.indexOf(user.role) !== -1;
  const forbidden = function () { return _deny_('FORBIDDEN', "You don't have permission to do that.", { forbidden: true }); };

  if (action === 'getTilLog') {
    if (!isApprover) p.trainer = user.name;           // everyone else only ever sees their own entries
    return null;
  }

  if (action === 'approveTilEntry') {
    p.approvedBy = user.name;
    return null;
  }

  if (action === 'saveTilEntry') {
    if (isApprover) return null;
    const asked = String(p.trainer || '').trim();
    if (asked && asked !== user.name) return forbidden();
    p.trainer = user.name;
    p.approvalStatus = 'Pending';                     // you cannot approve your own TiL
    p.approvedBy = '';
    const id = String(p.id || '').trim();
    if (id) {
      const info = _tilEntryInfo_(id);
      if (info) {
        if (info.trainer !== user.name) return forbidden();          // not your entry
        if (info.status === 'approved') {
          // Already approved: you may still record that you took the time off,
          // but you cannot change the hours earned or the approval itself.
          if ((parseFloat(p.tilEarned) || 0) !== info.earned) return forbidden();
          p.approvalStatus = 'Approved';
          p.approvedBy = info.approvedBy;
        }
      }
    }
    return null;
  }

  if (action === 'deleteTilEntry') {
    if (isApprover) return null;
    const info = _tilEntryInfo_(String(p.id || '').trim());
    if (info && (info.trainer !== user.name || info.status === 'approved')) return forbidden();
    return null;
  }

  if (action === 'notifyTilEmail') {
    const to = String(p.to || '').trim().toLowerCase();
    if (!/^[a-z0-9._%+'-]+@(street\.co\.uk|agentsoftware\.net|agentsoftware\.slack\.com)$/.test(to)) {
      return _deny_('FORBIDDEN', 'That email address is not allowed.', { forbidden: true });
    }
    if (String(p.subject || '').length > 200 || String(p.body || '').length > 5000) {
      return _deny_('FORBIDDEN', 'That message is too long.', { forbidden: true });
    }
    if (!_rateLimitOk_('mail_' + user.id, 40, 3600)) {
      return _deny_('RATE_LIMIT', 'Too many emails sent. Please try again later.', {});
    }
    return null;
  }
  return forbidden();
}

function _tilEntryInfo_(id) {
  if (!id) return null;
  const sheet = _tilSheet();
  if (!sheet) return null;
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return null;
  const vals = sheet.getRange(2, 1, lastRow - 1, TCOL.TOTAL_COLS).getValues();
  for (let i = 0; i < vals.length; i++) {
    if (String(vals[i][TCOL.ENTRY_ID] || '').trim() === id) {
      return {
        trainer   : String(vals[i][TCOL.TRAINER] || '').trim(),
        status    : String(vals[i][TCOL.APPROVAL_STATUS] || '').trim().toLowerCase(),
        approvedBy: String(vals[i][TCOL.APPROVED_BY] || '').trim(),
        earned    : parseFloat(vals[i][TCOL.TIL_EARNED]) || 0,
      };
    }
  }
  return null;
}

function _hash16_(s) {
  return bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)).slice(0, 16);
}

// Soft cap: at most `max` calls per `windowSecs` for a key.
function _rateLimitOk_(key, max, windowSecs) {
  const cache = CacheService.getScriptCache();
  const k = 'rl_' + key;
  const n = parseInt(cache.get(k) || '0', 10);
  if (n >= max) return false;
  cache.put(k, String(n + 1), windowSecs);
  return true;
}

// ================================================================
// USERS: match a verified email to a Users row (cached for 60 seconds;
// saveUser / removeUser clear the cache straight away). No PINs here.
// ================================================================
function _usersByEmail_() {
  const cache = CacheService.getScriptCache();
  const raw = cache.get(USER_CACHE_KEY);
  if (raw) return JSON.parse(raw);

  const values = _namedSheet(SHEET_NAMES.USERS).getDataRange().getValues();
  const map = {};
  for (let i = HEADER_ROWS; i < values.length; i++) {
    const row = values[i];
    const id = String(row[UCOL.USER_ID] || '').trim();
    const email = String(row[UCOL.EMAIL] || '').trim().toLowerCase();
    if (!id || !email) continue;
    let custom = {};
    try { const r = String(row[UCOL.CUSTOM_PERMS] || '').trim(); if (r) custom = JSON.parse(r); } catch (_) {}
    let role = String(row[UCOL.USER_TYPE] || 'viewer').trim().toLowerCase();
    if (ALL_ROLES.indexOf(role) === -1) role = 'viewer';
    (map[email] = map[email] || []).push({
      id: id,
      name: [String(row[UCOL.FIRST_NAME] || '').trim(), String(row[UCOL.LAST_NAME] || '').trim()].filter(Boolean).join(' '),
      role: role,
      active: _bool(row[UCOL.ACTIVE]),
      custom: custom,
    });
  }
  cache.put(USER_CACHE_KEY, JSON.stringify(map), USER_CACHE_SECS);
  return map;
}

function _findUserByEmail_(email) {
  const list = (_usersByEmail_()[String(email || '').trim().toLowerCase()] || []).filter(function (u) { return u.active; });
  if (list.length !== 1) return null;       // none, or ambiguous: fail closed
  return list[0];
}

function _invalidateUserCache_() {
  CacheService.getScriptCache().remove(USER_CACHE_KEY);
}

// ================================================================
// FIREBASE ID TOKEN VERIFICATION
// Checks Google's signature on the token, then the claims.
// Returns { email, uid } or throws an error named 'AuthError'.
// (Apps Script has no built-in RSA verify, so this does the maths with BigInt.)
// ================================================================
function verifyFirebaseIdToken_(idToken) {
  if (!idToken || typeof idToken !== 'string') throw authError_('Missing token');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw authError_('Malformed token');

  let header, payload;
  try {
    header  = JSON.parse(b64urlToString_(parts[0]));
    payload = JSON.parse(b64urlToString_(parts[1]));
  } catch (err) {
    throw authError_('Malformed token');
  }
  if (header.alg !== 'RS256' || !header.kid) throw authError_('Bad token header');

  const pem = getCertForKid_(header.kid);
  if (!pem) throw authError_('Unknown signing key');
  const key = rsaKeyFromCertPem_(pem);
  const sig = unsigned_(b64urlDecode_(parts[2]));
  if (!verifyRs256_(parts[0] + '.' + parts[1], sig, key)) throw authError_('Bad signature');

  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== 'https://securetoken.google.com/' + FB_PROJECT_ID) throw authError_('Bad issuer');
  if (payload.aud !== FB_PROJECT_ID) throw authError_('Bad audience');
  if (typeof payload.exp !== 'number' || payload.exp <= now) throw authError_('Token expired');
  if (typeof payload.iat !== 'number' || payload.iat > now + CLOCK_SKEW_SECS) throw authError_('Bad issue time');
  if (typeof payload.sub !== 'string' || !payload.sub) throw authError_('Bad subject');
  if (payload.email_verified !== true) throw authError_('Email not verified');

  const email = String(payload.email || '').trim().toLowerCase();
  const at = email.lastIndexOf('@');
  const domain = at > 0 ? email.slice(at + 1) : '';
  if (ALLOWED_EMAIL_DOMAINS.indexOf(domain) === -1) throw authError_('Email domain not allowed');

  return { email: email, uid: payload.sub };
}

function authError_(msg) { const e = new Error(msg); e.name = 'AuthError'; return e; }

function getCertForKid_(kid) {
  const cache = CacheService.getScriptCache();
  const raw = cache.get(CERT_CACHE_KEY);
  let entry = raw ? JSON.parse(raw) : null;
  if (entry && entry.certs[kid]) return entry.certs[kid];
  // Unknown key id: Google may have rotated keys. Refetch, but at most once a minute.
  if (entry && Date.now() - entry.fetchedAt < 60000) return null;
  entry = fetchCerts_();
  return entry.certs[kid] || null;
}

function fetchCerts_() {
  const res = UrlFetchApp.fetch(FB_CERTS_URL, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('Could not fetch Google certificates');
  const certs = JSON.parse(res.getContentText());
  const headers = res.getHeaders() || {};
  const cc = headers['Cache-Control'] || headers['cache-control'] || '';
  const m = /max-age=(\d+)/.exec(cc);
  const ttl = Math.max(300, Math.min(m ? parseInt(m[1], 10) : 3600, 21600));   // CacheService max is 6 hours
  const entry = { fetchedAt: Date.now(), certs: certs };
  CacheService.getScriptCache().put(CERT_CACHE_KEY, JSON.stringify(entry), ttl);
  return entry;
}

function verifyRs256_(signingInput, sigBytes, key) {
  const k = Math.ceil(key.n.toString(16).length / 2);
  if (sigBytes.length !== k) return false;
  const s = bytesToBigInt_(sigBytes);
  if (s >= key.n) return false;
  let em = modPow_(s, key.e, key.n).toString(16);
  while (em.length < k * 2) em = '0' + em;
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, signingInput, Utilities.Charset.UTF_8);
  const t = '3031300d060960864801650304020105000420' + bytesToHex_(unsigned_(digest));
  const psLen = k - 3 - t.length / 2;
  if (psLen < 8) return false;
  return em === '0001' + new Array(psLen + 1).join('ff') + '00' + t;
}

function modPow_(base, exp, mod) {
  // BigInt() function calls rather than 1n literals: the Apps Script editor rejects the literal form.
  const ZERO = BigInt(0), ONE = BigInt(1);
  let result = ONE;
  base = base % mod;
  while (exp > ZERO) {
    if (exp & ONE) result = (result * base) % mod;
    exp >>= ONE;
    base = (base * base) % mod;
  }
  return result;
}

function rsaKeyFromCertPem_(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = unsigned_(Utilities.base64Decode(b64));
  const cert = derRead_(der, 0);
  const tbs = derRead_(der, cert.start);
  let pos = tbs.start;
  const first = derRead_(der, pos);
  if (first.tag === 0xa0) pos = first.end;
  for (let i = 0; i < 5; i++) pos = derRead_(der, pos).end;
  const spki = derRead_(der, pos);
  const alg = derRead_(der, spki.start);
  const bits = derRead_(der, alg.end);
  const rsa = derRead_(der, bits.start + 1);
  const nT = derRead_(der, rsa.start);
  const eT = derRead_(der, nT.end);
  return { n: bytesToBigInt_(der.slice(nT.start, nT.end)), e: bytesToBigInt_(der.slice(eT.start, eT.end)) };
}

function derRead_(b, pos) {
  const tag = b[pos];
  let len = b[pos + 1];
  let p = pos + 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + b[p++]; }
  return { tag: tag, start: p, end: p + len };
}

function b64urlDecode_(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Utilities.base64Decode(s);
}
function b64urlToString_(s) { return Utilities.newBlob(b64urlDecode_(s)).getDataAsString('UTF-8'); }
function unsigned_(arr) { return arr.map(function (b) { return b & 0xff; }); }
function bytesToHex_(arr) { return arr.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join(''); }
function bytesToBigInt_(arr) { return BigInt('0x' + bytesToHex_(arr)); }
