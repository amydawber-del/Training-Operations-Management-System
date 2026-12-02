// ================================================================
// GOOGLE SIGN-IN CHECK
//
// How to add this (about 5 minutes):
//   1. In the Apps Script editor, click the + next to "Files", choose
//      "Script", and name it Auth. Paste ALL of this file in.
//   2. Open your existing script file and find this line near the top of doGet:
//          const action = (e.parameter.action || '').trim();
//      Add these two lines straight underneath it:
//          const authError = _checkSignIn(e, action);
//          if (authError) return _respond(authError, e);
//   3. Click Save, then Deploy > Manage deployments > the pencil icon >
//      Version: "New version" > Deploy. (Without this step the live link
//      keeps running the old code. The link itself does not change.)
//
// Emergency off switch: set ENFORCE_SIGN_IN to false and deploy a new
// version. Everything goes back to being open.
// ================================================================

const FIREBASE_API_KEY = 'AIzaSyCxbYo9H1n-sZtk-rdcqJWs0kDNJHTh0RQ';
const ALLOWED_EMAIL_DOMAINS = ['agentsoftware.net', 'street.co.uk'];
const ENFORCE_SIGN_IN = true;

// Anyone can call these without signing in. Everything else needs a
// signed-in @agentsoftware.net or @street.co.uk account.
const OPEN_ACTIONS = {
  ping: true,

  // Training request form
  submitRequest: true,
  getTrainingMenu: true,
  getDepartments: true,
  getTrainingTypes: true,
  getAgenda: true,

  // TilTracker (still uses name and PIN, so these stay open until it
  // gets Google sign-in too)
  getUsers: true,
  getTilLog: true,
  saveTilEntry: true,
  deleteTilEntry: true,
  approveTilEntry: true,
  notifyTilEmail: true,

  // Quiz
  quizGetUsers: true,
  quizCheckEligibility: true,
  quizStart: true,
  quizSubmit: true,
};

// Returns null if the request is allowed, or an error object to send back.
function _checkSignIn(e, action) {
  if (!ENFORCE_SIGN_IN || OPEN_ACTIONS[action]) return null;

  const token = (e && e.parameter && e.parameter.idToken) || '';
  if (!token) {
    return {
      success: false,
      authRequired: true,
      error: 'Sign-in required. Please sign in to the dashboard with your Google account.',
    };
  }

  const email = _emailFromIdToken(token);
  if (!email) {
    return {
      success: false,
      authRequired: true,
      error: 'Your sign-in could not be checked. Please refresh the page and sign in again.',
    };
  }

  const domain = email.split('@')[1] || '';
  if (ALLOWED_EMAIL_DOMAINS.indexOf(domain) === -1) {
    return {
      success: false,
      authRequired: true,
      error: 'This account is not allowed to use the dashboard.',
    };
  }

  return null;
}

// Asks Google who the sign-in token belongs to. Returns the lower-case email,
// or an empty string if the token is not valid. Good results are remembered for
// 5 minutes so the dashboard stays quick.
function _emailFromIdToken(token) {
  const cache = CacheService.getScriptCache();
  const key = 'idt_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)
  );

  const cached = cache.get(key);
  if (cached) return cached;

  try {
    const res = UrlFetchApp.fetch(
      'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY,
      {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({ idToken: token }),
        muteHttpExceptions: true,
      }
    );
    if (res.getResponseCode() !== 200) return '';

    const data = JSON.parse(res.getContentText());
    const user = data.users && data.users[0];
    if (!user || !user.email || !user.emailVerified) return '';

    const email = String(user.email).toLowerCase();
    cache.put(key, email, 300);
    return email;
  } catch (err) {
    console.error('_emailFromIdToken error:', err.message);
    return '';
  }
}
