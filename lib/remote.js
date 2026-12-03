'use strict';
// The one place this module names GitHub's MCP tools: a rename on the server
// is one entry here. Recorded 2026-11-11 (test/fixtures/mcp-results).
//
// ctx.call on a remote, `remote:<name>/<tool>`, resolves to the MCP
// CallToolResult as the server sent it, `{content: [{type: 'text', text}],
// isError?}` (countinghouse's remote client).
const REMOTE = 'github';

const TOOLS = {
  listRuns: {tool: 'actions_list', method: 'list_workflow_runs'},
  failedJobs: {tool: 'actions_list', method: 'list_workflow_jobs'},
  jobLog: {tool: 'get_job_logs'},
  runCommits: {tool: 'list_commits'},
  fileCommits: {tool: 'list_commits'}
};

const textsOf = (result) => (Array.isArray(result && result.content) ? result.content : [])
  .filter((c) => c != null && c.type === 'text' && typeof c.text === 'string')
  .map((c) => c.text);

// One of our actions on the server -> {error: string} when the tool answered
// with an error, else {body}: the JSON its text carries.
async function request(ctx, action, args) {
  const {tool, method} = TOOLS[action];
  const result = await ctx.call(`remote:${REMOTE}/${tool}`, method != null ? {method, ...args} : args);
  const texts = textsOf(result);
  if (result != null && result.isError === true) return {error: texts.join('\n')};
  // The answer is the first text part; a note after it is not part of it.
  try {
    return {body: JSON.parse(texts[0])};
  } catch {
    throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered ${action} with something that is not JSON`);
  }
}

// A log past retention (410 Gone) or gone (404 Not Found): GitHub's status
// reaches us only in the server's error text, read as every refusal's status
// is (statusOf, below), in any of its forms -- the log download's ("unexpected
// status code: 410", in a job_id call's isError text and a run_id call's
// logs[].error), GitHub's client's ("GET <url>: 410 <message> []"), or
// "<url>: 404 Not Found", "<url>: 410 gone", "<url>: 404". -> 410 or 404, or
// null (no expiry).
const expiryOf = (text) => {
  const status = statusOf(text);
  return status === 410 || status === 404 ? status : null;
};

// The status a refusal's text gives, with or without its reason phrase
// ("…: 404 Not Found", "unexpected status code: 401"): the last one the text
// gives (a number earlier in it, "401 requests left", is not). -> a number,
// or null (none).
// ("…status code: 404"; "<url>: 404 Not Found", a reason phrase after it, on
// the colon's own line; or GitHub's client's own form, "GET <url>: 404 <its
// message> []", whatever the message, empty or lowercase: anchored by the
// method and URL before it; or
// the same with no method, "<url>: 410 gone", "<url>: 404", anchored by the
// URL, one token, before it -- a number in its path or its port is none.
// As in the client form, whatever follows the number is taken as its
// message. With no URL before it and a lowercase word or none after it,
// "job 7: 410 gone" reads as none: an id or a count is as likely there as a
// status, and none costs only a retry hint)
const STATUS = /status code:?\s*([1-5]\d\d)\b|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD) \S+: ([1-5]\d\d)(?=\s|$)|:[ \t]*([1-5]\d\d) [A-Z]|\bhttps?:\/\/\S+: ([1-5]\d\d)(?=\s|$)/g;
function statusOf(text) {
  if (typeof text !== 'string') return null;
  const all = [...text.matchAll(STATUS)];
  if (!all.length) return null;
  const last = all[all.length - 1];
  return Number(last[1] || last[2] || last[3] || last[4]);
}

// A refusal that is a rate limit: a 429, or an error whose text names one,
// whatever its status or none, but a 401 or a 404, which say what is wrong
// (the token, the name) and keep their class (a bare 403 may be a
// permission, and is not one). Else the rate limit wins: stopping is the safe side
// (a false stop costs one answer; calling on while limited spends the
// user's quota, and GitHub warns it may ban the integration). A caller stops
// calling on it; the answer this module receives gives no time to wait for
// (GitHub may send Retry-After; it doesn't reach the module).
function rateLimited(text) {
  const status = statusOf(text);
  return status === 429 || (status !== 401 && status !== 404 && typeof text === 'string' && /rate limit/i.test(text));
}

// The status a refusal is classed by: statusOf's, when it is 400 or above.
// A status below 400 in an error text is unexpected (the call failed, and
// what that status meant there is unknown), so it is taken as none: a retry
// is not said to be no help when we can't tell.
function refusalStatus(text) {
  const status = statusOf(text);
  return status != null && status >= 400 ? status : null;
}
// The class of a refusal, by its status: every refusal has one.
// In this order: a 401 or a 404 first (they say what is wrong: the token,
// the name; and that a retry won't help), then a rate limit (with any other
// status or none), then the rest by the status: 408 and 425 say the request
// was not taken this time, 501 and 505 that it can't be served as made.
function classOf(text) {
  const status = refusalStatus(text);
  if (status === 401) return 'token-refused';
  if (status === 404) return 'not-found';
  if (rateLimited(text)) return 'rate-limit';
  if (status == null) return 'no-status';
  if (status === 403) return 'access-denied';
  if (status === 408 || status === 425) return 'not-taken';
  if (status >= 500 && status !== 501 && status !== 505) return 'server';
  return 'refused';
}
// The cause each class gives, said in the message (only the message reaches
// the model; the server's text stays in details.serverText), with whether
// trying again may help. `permission` is the one the action needs (Actions,
// or Contents for commits).
const CAUSES = {
  'token-refused': () => 'the token was refused (401: missing, expired or revoked); trying again won\'t help until the token is replaced',
  'access-denied': (status, permission) => `access denied (403): the token may not read ${permission} there, or a rate limit was hit; if it was a rate limit, wait before trying again`,
  'not-found': () => 'not found, or the token cannot see it (404); trying again won\'t help unless the name or the token\'s access changes',
  'rate-limit': (status) => (status != null ? `a rate limit was hit (${status}); wait before trying again` : 'a rate limit was hit, with no status given; wait before trying again'),
  'not-taken': (status) => `the request was turned away this time (${status}); trying again may help`,
  server: (status) => `a failure on GitHub's side (${status}); trying again may help`,
  refused: (status) => `the request was refused (${status}); trying it again the same way won't help`,
  'no-status': () => 'the error carried no status; trying again may help'
};
// the classes trying again may help with, as far as the refusal tells
const TRANSIENT = new Set(['server', 'not-taken', 'no-status']);
// -> ': <cause>'
function causeOf(text, permission = 'Actions') {
  return `: ${CAUSES[classOf(text)](refusalStatus(text), permission)}`;
}

// A refusal's details: the server's text; its status (null when the text
// gives none, or one below 400); rateLimited: true when it is a rate limit
// (above); and transient: true when nothing in it says trying again can't
// help (GitHub's side failing, a 408 or 425, no status): not that it will.
// A caller decides on these without reading words.
function refusalDetails(text) {
  return {serverText: text, status: refusalStatus(text), ...(rateLimited(text) ? {rateLimited: true} : {}), ...(TRANSIENT.has(classOf(text)) ? {transient: true} : {})};
}

// A refusal of one of our actions, said and logged: -> {cause, details}, the
// message's cause and the error's details. One line for the operator: the
// action, the status the text gives (any, as found) and the class, and how
// many bytes GitHub's text had, never the text itself (it names the
// repository, and may carry more). On stderr, which reaches the operator's
// log prefixed with the module's name; ctx.log would not: it writes the
// device log in the runtime's store.
function refusal(action, text, permission = 'Actions') {
  const status = statusOf(text);
  const bytes = typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0;
  process.stderr.write(`GitHub answered ${action} with ${status != null ? `HTTP ${status}` : 'no status'} (${classOf(text)}); ${bytes} bytes of its text, not logged\n`);
  return {cause: causeOf(text, permission), details: refusalDetails(text)};
}

module.exports = {TOOLS, request, expiryOf, causeOf, classOf, statusOf, rateLimited, refusalDetails, refusal};
