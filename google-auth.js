/* ================================================================
 * google-auth.js
 * "Sign in with Google" for the Training Operations dashboard.
 *
 * What this does, in plain terms:
 *   - Replaces the name + PIN screen with a Google sign-in button.
 *   - Keeps people signed in across refreshes and closed tabs.
 *   - Only lets in @agentsoftware.net and @street.co.uk accounts.
 *   - Matches the Google email to the person in the Users sheet, so
 *     roles and permissions work exactly as before.
 *   - Sends proof of sign-in with every request to the Google Sheet
 *     backend, so the backend can refuse anyone who is not signed in.
 *
 * Load order: this file must load AFTER gas-jsonp-patch.js.
 * ================================================================ */
(function () {
  'use strict';

  var FIREBASE_CONFIG = {
    apiKey: 'AIzaSyCxbYo9H1n-sZtk-rdcqJWs0kDNJHTh0RQ',
    authDomain: 'training-operations-dashboard.firebaseapp.com',
    projectId: 'training-operations-dashboard',
    storageBucket: 'training-operations-dashboard.firebasestorage.app',
    messagingSenderId: '863068567521',
    appId: '1:863068567521:web:20ca2546834e3384a004a0'
  };

  // Only these email domains can use the dashboard.
  var ALLOWED_DOMAINS = ['agentsoftware.net', 'street.co.uk'];
  var APPS_SCRIPT_PREFIX = 'https://script.google.com/macros/s/';

  var auth = null;
  var authChecked = false;     // has Firebase told us yet whether someone is signed in?
  var enteredUid = null;       // stops the dashboard being entered twice for one sign-in
  var runId = 0;               // lets a newer sign-in attempt cancel an older one
  var pendingMessage = '';     // message to show on the sign-in card after a sign-out
  var pendingIsError = false;

  function $(id) { return document.getElementById(id); }

  function whenReady(fn) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', fn);
    } else {
      fn();
    }
  }

  // Change PIN no longer applies once people sign in with Google.
  (function hideChangePin() {
    var style = document.createElement('style');
    style.textContent = 'button[onclick="changeMyPin()"] { display: none !important; }';
    (document.head || document.documentElement).appendChild(style);
  })();

  /* ---------- Sign-in card ---------- */

  function showCard(opts) {
    opts = opts || {};
    var screen = $('loginScreen');
    if (!screen) return;
    screen.style.display = 'flex';
    var header = $('mainHeader'); if (header) header.style.display = 'none';
    var content = $('mainContent'); if (content) content.style.display = 'none';
    var sidebar = $('iconSidebar'); if (sidebar) sidebar.style.display = 'none';
    var s1 = $('loginStep1'); if (s1) s1.style.display = 'none';
    var s2 = $('loginStep2'); if (s2) s2.style.display = 'none';

    var card = $('loginGoogle');
    if (card) card.style.display = 'block';
    var msg = $('loginGoogleMsg');
    if (msg) {
      msg.textContent = opts.message || '';
      msg.style.color = opts.isError ? '#c0303d' : 'var(--text--dark--30)';
    }
    var btn = $('googleSignInBtn');
    if (btn) {
      btn.style.display = opts.showButton === false ? 'none' : 'flex';
      btn.disabled = false;
    }
    var sw = $('googleSwitchBtn');
    if (sw) sw.style.display = opts.showSwitch ? 'block' : 'none';
  }

  // The old code calls showLogin() when the page loads. Now it only needs to
  // show a "checking" message until Firebase has told us who is signed in.
  window.showLogin = function () {
    if (!authChecked) showCard({ message: 'Checking your sign in...', showButton: false });
  };

  window.googleSignIn = function () {
    if (!auth) return;
    var btn = $('googleSignInBtn');
    if (btn) btn.disabled = true;
    var provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    auth.signInWithPopup(provider).catch(function (err) {
      if (btn) btn.disabled = false;
      var code = (err && err.code) || '';
      var text;
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        text = 'Sign in was cancelled. Click the button when you are ready.';
      } else if (code === 'auth/popup-blocked') {
        text = 'Your browser blocked the Google sign-in window. Allow pop-ups for this site, then try again.';
      } else {
        text = 'Sign in did not work (' + (code || (err && err.message) || 'unknown error') + '). Please try again.';
      }
      showCard({ message: text, isError: true, showButton: true });
    });
  };

  window.googleSwitchAccount = function () {
    pendingMessage = '';
    pendingIsError = false;
    if (auth) auth.signOut();
  };

  window.logout = function () {
    currentUser = null;
    enteredUid = null;
    runId++;
    pendingMessage = '';
    pendingIsError = false;
    if (auth) {
      auth.signOut().catch(function () {
        showCard({ message: 'Sign in with your Street Group or Agent Software Google account.', showButton: true });
      });
    } else {
      showCard({ message: 'Sign in with your Street Group or Agent Software Google account.', showButton: true });
    }
  };

  /* ---------- Sending proof of sign-in to the backend ---------- */

  function installFetchWrapper() {
    var previousFetch = window.fetch;
    window.fetch = function (input, init) {
      var url = (typeof input === 'string') ? input : '';
      if (url.indexOf(APPS_SCRIPT_PREFIX) === 0 && auth && auth.currentUser && url.indexOf('idToken=') === -1) {
        return auth.currentUser.getIdToken().then(function (token) {
          var sep = url.indexOf('?') === -1 ? '?' : '&';
          return previousFetch(url + sep + 'idToken=' + encodeURIComponent(token), init);
        }, function () {
          return previousFetch(input, init);
        });
      }
      return previousFetch(input, init);
    };
  }

  /* ---------- Matching the Google account to a dashboard user ---------- */

  function emailLocalPart(email) {
    return String(email || '').trim().toLowerCase().split('@')[0];
  }

  function cleanName(name) {
    return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function findDashboardUser(email, displayName) {
    var active = trainers.filter(function (u) { return u.active !== false; });

    // 1. Exact email match
    var byEmail = active.filter(function (u) {
      return String(u.email || '').trim().toLowerCase() === email;
    });
    if (byEmail.length === 1) return { user: byEmail[0], matchedBy: 'email' };
    if (byEmail.length > 1) return { user: null };

    // 2. First sign-in fallback: match on full name, but only where the sheet has
    //    no email for that person, or has the same name on the other company domain.
    var wanted = cleanName(displayName);
    if (wanted) {
      var byName = active.filter(function (u) {
        if (cleanName(u.name) !== wanted) return false;
        var sheetEmail = String(u.email || '').trim();
        return !sheetEmail || emailLocalPart(sheetEmail) === emailLocalPart(email);
      });
      if (byName.length === 1) return { user: byName[0], matchedBy: 'name' };
    }
    return { user: null };
  }

  // Saves the Google email onto the user's row (only used when it was blank).
  function saveEmailToSheet(u, email) {
    var parts = String(u.name || '').split(' ');
    var customPerms = (u.customPerms && Object.keys(u.customPerms).length) ? JSON.stringify(u.customPerms) : '';
    var params = new URLSearchParams({
      action: 'saveUser',
      userId: u.id || '',
      firstName: u.firstName || parts[0] || '',
      lastName: u.lastName || parts.slice(1).join(' '),
      department: u.department || u.jobTitle || '',
      role: u.role || 'viewer',
      active: u.active === false ? 'false' : 'true',
      dateAdded: u.dateAdded || '',
      addedBy: u.addedBy || '',
      notes: u.notes || '',
      customPerms: customPerms,
      color: u.color || '',
      pin: u.pin || '',
      email: email,
      lastActive: u.lastActive || ''
    });
    u.email = email;
    try { localStorage.setItem('dashUsersCache', JSON.stringify(trainers)); } catch (_) {}
    return fetch(SCRIPT_URL + '?' + params.toString(), { method: 'GET', redirect: 'follow' })
      .catch(function (e) { console.warn('[google-auth] could not save email:', e && e.message); });
  }

  /* ---------- Loading the team list and entering the dashboard ---------- */

  async function fetchUsers() {
    var res = await fetch(SCRIPT_URL + '?action=getUsers&t=' + Date.now(), { method: 'GET', redirect: 'follow' });
    var json = await res.json();
    if (!json || json.success === false) {
      throw new Error((json && json.error) || 'The team list did not load.');
    }
    if (!json.users || !json.users.length) {
      throw new Error('No users were found in the Users sheet.');
    }
    return json.users;
  }

  async function handleSignedIn(user, myRun) {
    var email = String(user.email || '').trim().toLowerCase();
    var domain = email.split('@')[1] || '';

    if (!user.emailVerified || ALLOWED_DOMAINS.indexOf(domain) === -1) {
      pendingMessage = (email || 'That account') + ' cannot be used here. Please sign in with your @street.co.uk or @agentsoftware.net Google account.';
      pendingIsError = true;
      await auth.signOut();
      return;
    }

    showCard({ message: 'Signing you in...', showButton: false });

    var users;
    try {
      users = await fetchUsers();
    } catch (err) {
      if (myRun !== runId) return;
      showCard({
        message: 'Signed in as ' + email + ', but the team list could not be loaded (' + err.message + '). Please refresh and try again.',
        isError: true, showButton: false, showSwitch: true
      });
      return;
    }
    if (myRun !== runId) return;

    var localPrefs = {};
    try { localPrefs = JSON.parse(localStorage.getItem('dashUserPrefs') || '{}'); } catch (_) {}
    trainers = users.map(function (u) { return Object.assign({}, u, localPrefs[u.id] || {}); });
    try { localStorage.setItem('dashUsersCache', JSON.stringify(trainers)); } catch (_) {}
    try { populateLoginSelect(); } catch (_) {}

    var found = findDashboardUser(email, user.displayName);
    if (!found.user) {
      showCard({
        message: 'You are signed in as ' + email + ', but this account is not set up in the dashboard yet. Ask an admin to add your email address to the users list, then try again.',
        isError: true, showButton: false, showSwitch: true
      });
      return;
    }

    if (found.matchedBy === 'name' && !String(found.user.email || '').trim()) {
      saveEmailToSheet(found.user, email);
    }

    currentUser = found.user;
    enteredUid = user.uid;

    // These used to load before sign-in. They need the sign-in proof now.
    try { await loadPermissions(); } catch (_) {}
    try { await Promise.allSettled([loadDepartments(), loadTrainingTypes()]); } catch (_) {}
    if (myRun !== runId) return;

    enterDashboard();
    try { loadIcsData(); } catch (_) {}
  }

  /* ---------- Start up ---------- */

  function init() {
    if (typeof firebase === 'undefined' || !firebase.auth) {
      authChecked = true;
      whenReady(function () {
        showCard({
          message: 'Google sign-in could not load. Check your connection and refresh the page.',
          isError: true, showButton: false
        });
      });
      return;
    }

    firebase.initializeApp(FIREBASE_CONFIG);
    auth = firebase.auth();
    auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(function () {});
    installFetchWrapper();

    // If Firebase is slow to answer, give a gentle nudge.
    setTimeout(function () {
      if (!authChecked) {
        showCard({
          message: 'Sign in is taking longer than usual. If this stays here, refresh the page.',
          showButton: false
        });
      }
    }, 10000);

    auth.onAuthStateChanged(function (user) {
      authChecked = true;
      var myRun = ++runId;
      whenReady(function () {
        if (!user) {
          enteredUid = null;
          showCard({
            message: pendingMessage || 'Sign in with your Street Group or Agent Software Google account.',
            isError: pendingIsError,
            showButton: true
          });
          pendingMessage = '';
          pendingIsError = false;
          return;
        }
        if (enteredUid === user.uid) return;
        handleSignedIn(user, myRun);
      });
    });
  }

  init();
})();
