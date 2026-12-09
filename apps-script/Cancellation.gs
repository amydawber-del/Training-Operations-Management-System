// ================================================================
// CANCELLATION NOTIFICATION (Slack + HubSpot ticket)
//
// When an UPCOMING BOOKING is cancelled in the dashboard, the dashboard
// calls this to:
//   1. Post a message in #training-accounting-street tagging Amy Dawber
//      (refund or credit note might be due, plus the cancellation policy)
//   2. Raise a HubSpot ticket in the "Street Training Requests (Internal)"
//      pipeline, status "Training Request Received", owned by Amy Dawber,
//      named "<Company> - Cancellation"
//
// The dashboard builds the wording (Slack message, ticket name and ticket
// description), so to change the wording or the policy text, edit
// index.html rather than this file.
//
// How to add this (about 5 minutes):
//   1. In the Apps Script editor, click the + next to "Files", choose
//      "Script", and name it Cancellation. Paste ALL of this file in.
//   2. Open your existing script file and find the line in doGet that
//      reads the action (const action = ...). Underneath the sign-in
//      check from Auth.gs, add this line:
//          if (action === 'notifyCancellation') return _respond(notifyCancellation_(e), e);
//   3. Check the two secret names below exist in
//      Project Settings > Script properties (see SECRET NAMES).
//   4. Click Save, then Deploy > Manage deployments > the pencil icon >
//      Version: "New version" > Deploy.
//
// Note: this action is NOT in OPEN_ACTIONS in Auth.gs, so it needs a
// signed-in @agentsoftware.net or @street.co.uk account. Leave it that way.
// ================================================================

const CANCEL_SLACK_CHANNEL_ID   = 'C08AZFSS9AA';   // #training-accounting-street
const CANCEL_HUBSPOT_PIPELINE   = '828221807';     // Street Training Requests (Internal)
const CANCEL_HUBSPOT_STAGE      = '1226813480';    // Training Request Received
const CANCEL_HUBSPOT_OWNER_ID   = '1416474004';    // Amy Dawber

// SECRET NAMES: the script looks for the first of these that exists in
// Script properties. If your existing Slack / HubSpot code stores them
// under a different name, either add one of these names or change the lists.
const CANCEL_HUBSPOT_TOKEN_NAMES = ['HUBSPOT_TOKEN', 'HUBSPOT_ACCESS_TOKEN', 'HUBSPOT_PRIVATE_APP_TOKEN', 'HUBSPOT_API_KEY'];
const CANCEL_SLACK_TOKEN_NAMES   = ['SLACK_BOT_TOKEN', 'SLACK_TOKEN', 'SLACK_API_TOKEN'];

function _cancelSecret_(names) {
  const props = PropertiesService.getScriptProperties();
  for (let i = 0; i < names.length; i++) {
    const v = props.getProperty(names[i]);
    if (v) return v;
  }
  return '';
}

function notifyCancellation_(e) {
  const p = (e && e.parameter) || {};
  const slackMessage  = (p.slackMessage  || '').trim();
  const ticketSubject = (p.ticketSubject || '').trim();
  const ticketContent = (p.ticketContent || '').trim();
  if (!slackMessage || !ticketSubject || !ticketContent) {
    return { success: false, error: 'Missing cancellation details' };
  }

  const errors = [];
  let slackOk = false;
  let ticketId = '';

  // 1. Slack message (tags Amy via <@U0688PA99FU> in the message text)
  try {
    const slackToken = _cancelSecret_(CANCEL_SLACK_TOKEN_NAMES);
    if (!slackToken) throw new Error('No Slack bot token found in Script properties');
    const res = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { Authorization: 'Bearer ' + slackToken },
      payload: JSON.stringify({ channel: CANCEL_SLACK_CHANNEL_ID, text: slackMessage, link_names: true }),
      muteHttpExceptions: true,
    });
    const out = JSON.parse(res.getContentText());
    if (!out.ok) throw new Error('Slack: ' + (out.error || 'unknown error'));
    slackOk = true;
  } catch (err) {
    errors.push('Slack message failed: ' + err.message);
  }

  // 2. HubSpot ticket
  try {
    const hsToken = _cancelSecret_(CANCEL_HUBSPOT_TOKEN_NAMES);
    if (!hsToken) throw new Error('No HubSpot token found in Script properties');
    const res = UrlFetchApp.fetch('https://api.hubapi.com/crm/v3/objects/tickets', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + hsToken },
      payload: JSON.stringify({
        properties: {
          subject:           ticketSubject,
          content:           ticketContent,
          hs_pipeline:       CANCEL_HUBSPOT_PIPELINE,
          hs_pipeline_stage: CANCEL_HUBSPOT_STAGE,
          hubspot_owner_id:  CANCEL_HUBSPOT_OWNER_ID,
        },
      }),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    const body = JSON.parse(res.getContentText() || '{}');
    if (code < 200 || code >= 300) throw new Error('HubSpot: ' + (body.message || ('HTTP ' + code)));
    ticketId = body.id || '';
  } catch (err) {
    errors.push('HubSpot ticket failed: ' + err.message);
  }

  return {
    success: errors.length === 0,
    slackSent: slackOk,
    ticketId: ticketId,
    error: errors.join(' | '),
  };
}
