'use strict';
// A refusal from GitHub says its class, the status that gives it, and whether
// trying again may help, the same way for every action: in the message (only
// the message reaches the model) and in details, for a caller that decides
// without reading words (status, transient, rateLimited). Each refusal is
// logged once for the operator: the action, the status and the class, never
// GitHub's text.
const test = require('node:test');
const assert = require('node:assert');
const {fakeCtx} = require('./fake-ctx');
const listRuns = require('../handlers/githubService/listRuns');
const failedJobs = require('../handlers/githubService/failedJobs');
const jobLog = require('../handlers/githubService/jobLog');
const runCommits = require('../handlers/githubService/runCommits');
const fileCommits = require('../handlers/githubService/fileCommits');

const refused = (text) => ({result: {content: [{type: 'text', text}], isError: true}});
const SHA = 'a'.repeat(40);
// every action: how it is called, the tool it calls, its code, its message's lead, the permission it needs
const ACTIONS = [
  {name: 'listRuns', run: (ctx) => listRuns({repo: 'o/r', limit: 5}, ctx), tool: 'actions_list', code: 'REMOTE_FAILED', lead: 'GitHub\'s server could not list the runs of o/r', permission: 'Actions'},
  {name: 'failedJobs', run: (ctx) => failedJobs({repo: 'o/r', runId: '5'}, ctx), tool: 'actions_list', code: 'REMOTE_FAILED', lead: 'GitHub\'s server could not list the jobs of run 5', permission: 'Actions'},
  {name: 'jobLog', run: (ctx) => jobLog({repo: 'o/r', jobId: '7'}, ctx), tool: 'get_job_logs', code: 'LOG_UNAVAILABLE', lead: 'the log of job 7 is unavailable', permission: 'Actions'},
  {name: 'runCommits', run: (ctx) => runCommits({repo: 'o/r', commit: SHA}, ctx), tool: 'list_commits', code: 'REMOTE_FAILED', lead: `GitHub's server could not read commit ${SHA}`, permission: 'Contents'},
  {name: 'fileCommits', run: (ctx) => fileCommits({repo: 'o/r', path: 'lib/a.js', since: '2026-11-01T00:00:00Z', until: '2026-11-20T12:00:00Z'}, ctx), tool: 'list_commits', code: 'REMOTE_FAILED',
    lead: 'GitHub\'s server could not list the commits of lib/a.js in o/r', permission: 'Contents'}
];
const at = (status) => `failed: GET https://github.invalid/repos/o/r/x: ${status} []`;
// every class: GitHub's text, the cause said, and the details beside serverText
// (a 404 is not a refusal for runCommits: COMMIT_NOT_FOUND, nor for jobLog:
// an expiry, in every form)
const CLASSES = [
  {text: at('401 Unauthorized'), cause: () => 'the token was refused (401: missing, expired or revoked); trying again won\'t help until the token is replaced', status: 401},
  {text: at('403 Forbidden'), cause: (p) => `access denied (403): the token may not read ${p} there, or a rate limit was hit; if it was a rate limit, wait before trying again`, status: 403},
  {text: at('404 Not Found'), cause: () => 'not found, or the token cannot see it (404); trying again won\'t help unless the name or the token\'s access changes', status: 404, not: ['runCommits', 'jobLog']},
  {text: at('429 Too Many Requests'), cause: () => 'a rate limit was hit (429); wait before trying again', status: 429, rateLimited: true},
  {text: at('403 API rate limit exceeded for user ID 1.'), cause: () => 'a rate limit was hit (403); wait before trying again', status: 403, rateLimited: true},
  {text: at('502 Bad Gateway'), cause: () => 'a failure on GitHub\'s side (502); trying again may help', status: 502, transient: true},
  {text: 'failed: unexpected status code: 503', cause: () => 'a failure on GitHub\'s side (503); trying again may help', status: 503, transient: true},
  {text: at('504 Gateway Timeout'), cause: () => 'a failure on GitHub\'s side (504); trying again may help', status: 504, transient: true},
  // 501 and 505: the request can't be served as made
  {text: at('501 Not Implemented'), cause: () => 'the request was refused (501); trying it again the same way won\'t help', status: 501},
  {text: at('505 HTTP Version Not Supported'), cause: () => 'the request was refused (505); trying it again the same way won\'t help', status: 505},
  // 408 and 425: not taken this time
  {text: at('408 Request Timeout'), cause: () => 'the request was turned away this time (408); trying again may help', status: 408, transient: true},
  {text: at('425 Too Early'), cause: () => 'the request was turned away this time (425); trying again may help', status: 425, transient: true},
  // a rate limit wins over any class: one named with a 5xx, or with no status
  {text: at('503 API rate limit exceeded for user ID 1.'), cause: () => 'a rate limit was hit (503); wait before trying again', status: 503, rateLimited: true},
  {text: 'rate limit: 401 requests left, 503 Service Unavailable', cause: () => 'a rate limit was hit, with no status given; wait before trying again', status: null, rateLimited: true},
  // GitHub's client's form, a message after the status that is lowercase, or empty
  {text: 'failed: GET https://github.invalid/repos/o/r/x: 403 must have admin rights to Repository. []', cause: (p) => `access denied (403): the token may not read ${p} there, or a rate limit was hit; if it was a rate limit, wait before trying again`, status: 403},
  {text: 'failed: GET https://github.invalid/repos/o/r/x: 502  []', cause: () => 'a failure on GitHub\'s side (502); trying again may help', status: 502, transient: true},
  // the client form's status at the end of the text, or before a line break
  {text: 'failed: GET https://github.invalid/repos/o/r/x: 404', cause: () => 'not found, or the token cannot see it (404); trying again won\'t help unless the name or the token\'s access changes', status: 404, not: ['runCommits', 'jobLog']},
  {text: 'failed: GET https://github.invalid/repos/o/r/x: 502\na note', cause: () => 'a failure on GitHub\'s side (502); trying again may help', status: 502, transient: true},
  // "<url>: <status>" with no method before it: a lowercase reason, none at
  // the end, or " []" -- anchored by the URL, one token, before it (a port
  // in the URL is not a status)
  {text: 'failed: https://github.invalid/repos/o/r/x: 410 gone', cause: () => 'the request was refused (410); trying it again the same way won\'t help', status: 410, not: ['jobLog']},
  {text: 'failed: https://github.invalid/repos/o/r/x: 404', cause: () => 'not found, or the token cannot see it (404); trying again won\'t help unless the name or the token\'s access changes', status: 404, not: ['runCommits', 'jobLog']},
  {text: 'failed: https://github.invalid/repos/o/r/x: 503 service unavailable []', cause: () => 'a failure on GitHub\'s side (503); trying again may help', status: 503, transient: true},
  {text: 'failed: https://h.invalid:8443/x/7: 410 gone', cause: () => 'the request was refused (410); trying it again the same way won\'t help', status: 410, not: ['jobLog']},
  // a 401 or a 404 keeps its class though its text names a rate limit
  {text: at('401 Bad credentials; see the rate limit headers'), cause: () => 'the token was refused (401: missing, expired or revoked); trying again won\'t help until the token is replaced', status: 401},
  {text: at('400 Bad Request'), cause: () => 'the request was refused (400); trying it again the same way won\'t help', status: 400},
  {text: 'failed to list: read tcp: connection reset by peer', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  // a number that is not in a status's own form is none: an id, a line, a path
  {text: 'failed: GET https://github.invalid/repos/o/r/actions/runs/47133734756/jobs: EOF', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  {text: 'failed to read the log at line 502 of job 47133734756', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  {text: 'failed: GET https://github.invalid/repos/o/r/contents/404/a.js: EOF', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  {text: 'failed: https://github.invalid/repos/o/r/actions/jobs/410: EOF', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  {text: 'failed: https://github.invalid/repos/o/r/x/7: 4101', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  {text: 'failed: https://h.invalid:502/x/7: EOF', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  // (with no URL before it, "job 7: 410" may be an id or a count as well as a
  // status: none is read, and the cost is only a retry hint)
  {text: 'failed to get job logs for job 7: 410 gone', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  // (a status is on the line of the colon before it: one on the next line is none)
  {text: 'step failed at line 3:\n404 Not Found in cache', cause: () => 'the error carried no status; trying again may help', status: null, transient: true},
  // a status below 400 in an error text is unexpected: taken as none (logged as found)
  {text: at('302 Found'), cause: () => 'the error carried no status; trying again may help', status: null, found: 302, transient: true},
  {text: 'failed: unexpected status code: 200', cause: () => 'the error carried no status; trying again may help', status: null, found: 200, transient: true}
];

const caught = async (p) => {
  try { await p; } catch (err) { return err; }
  throw new Error('not refused');
};
// GitHub's refusals, with what the module writes to stderr while they are made
async function quietly(fn) {
  const write = process.stderr.write;
  const lines = [];
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try { return {result: await fn(), lines}; } finally { process.stderr.write = write; }
}

test('every action says the class of GitHub\'s refusal, and whether trying again may help', async () => {
  for (const a of ACTIONS) {
    for (const c of CLASSES.filter((k) => !(k.not || []).includes(a.name))) {
      const {result: err} = await quietly(() => caught(a.run(fakeCtx({[a.tool]: refused(c.text)}))));
      const where = `${a.name}: ${c.text}`;
      assert.strictEqual(err.code, a.code, where);
      // (the runtime renders a module's error as "CODE: message")
      assert.strictEqual(err.message, `${a.code}: ${a.lead}: ${c.cause(a.permission)}`, where);
      const expected = {serverText: c.text, status: c.status, ...(c.rateLimited ? {rateLimited: true} : {}), ...(c.transient ? {transient: true} : {})};
      assert.deepStrictEqual({...err.details}, expected, where);
    }
  }
});

test('another 4xx is the request refused, and a 422 is not taken for a commit not found outside runCommits', async () => {
  const {result: err} = await quietly(() => caught(listRuns({repo: 'o/r', limit: 5}, fakeCtx({actions_list: refused(at('422 Unprocessable Entity'))}))));
  assert.strictEqual(err.message, 'REMOTE_FAILED: GitHub\'s server could not list the runs of o/r: the request was refused (422); trying it again the same way won\'t help');
  assert.strictEqual(err.details.transient, undefined);
});

test('each refusal is logged once: the action, the status and the class, never GitHub\'s text', async () => {
  const CANARY = 'canary-7f3a91';
  for (const a of ACTIONS) {
    for (const c of CLASSES.filter((k) => !(k.not || []).includes(a.name))) {
      const text = `${c.text} ${CANARY}`;
      const {lines} = await quietly(() => caught(a.run(fakeCtx({[a.tool]: refused(text)}))));
      const where = `${a.name}: ${c.text}`;
      assert.strictEqual(lines.length, 1, where);
      const line = lines[0];
      assert.ok(!line.includes(CANARY), `${where}: the log carries GitHub's text`);
      assert.ok(!line.includes('github.invalid') && !line.includes('o/r'), `${where}: the log carries GitHub's text`);
      const found = c.found != null ? c.found : c.status;
      assert.match(line, new RegExp(`^GitHub answered ${a.name} with ${found != null ? `HTTP ${found}` : 'no status'} \\([a-z-]+\\); ${Buffer.byteLength(text)} bytes of its text, not logged\\n$`), where);
    }
  }
});

test('a commit runCommits can\'t find is COMMIT_NOT_FOUND, its refusal logged and detailed the same way', async () => {
  for (const [text, status] of [[at('404 Not Found'), 404], ['failed to list commits: 422 No commit found for SHA: ' + SHA, 422], ['failed to list commits: No commit found for SHA: ' + SHA, null]]) {
    const {result: err, lines} = await quietly(() => caught(runCommits({repo: 'o/r', commit: SHA}, fakeCtx({list_commits: refused(text)}))));
    assert.strictEqual(err.code, 'COMMIT_NOT_FOUND', text);
    assert.deepStrictEqual({...err.details}, {serverText: text, status}, text);
    assert.strictEqual(lines.length, 1, text);
    assert.match(lines[0], new RegExp(`^GitHub answered runCommits with ${status != null ? `HTTP ${status}` : 'no status'} \\(`), text);
  }
});

test('a 404 that names a rate limit is still not found, and runCommits\' COMMIT_NOT_FOUND carries no rate-limit flag', async () => {
  const text = at('404 Not Found; rate limit 5000');
  const {result: listed} = await quietly(() => caught(listRuns({repo: 'o/r', limit: 5}, fakeCtx({actions_list: refused(text)}))));
  assert.match(listed.message, /: not found, or the token cannot see it \(404\)/);
  const {result: commit} = await quietly(() => caught(runCommits({repo: 'o/r', commit: SHA}, fakeCtx({list_commits: refused(text)}))));
  assert.deepStrictEqual([commit.code, {...commit.details}], ['COMMIT_NOT_FOUND', {serverText: text, status: 404}]);
});

test('an answer that is not a refusal logs nothing', async () => {
  const ok = {result: {content: [{type: 'text', text: JSON.stringify({total_count: 0, workflow_runs: []})}]}};
  const {lines} = await quietly(() => listRuns({repo: 'o/r', limit: 5}, fakeCtx({actions_list: ok})).catch(() => null));
  assert.deepStrictEqual(lines, []);
});
