'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {fakeCtx, fixture, body} = require('./fake-ctx');
const jobLog = require('../handlers/githubService/jobLog');
const {expiryOf} = require('../lib/remote');

test('jobLog returns the text with line and byte counts', async () => {
  const ctx = fakeCtx({get_job_logs: fixture('get_job_logs-129693708246')});
  const {output} = await jobLog({repo: 'mchen6/countinghouse', jobId: '129693708246'}, ctx);
  const text = body('get_job_logs-129693708246').logs_content;
  assert.deepStrictEqual(output, {text, lines: 1539, bytes: Buffer.byteLength(text, 'utf8'), expired: false, expiredStatus: null, truncated: false});
  assert.deepStrictEqual(ctx.calls[0], {address: 'remote:github/get_job_logs', args: {owner: 'mchen6', repo: 'countinghouse', job_id: 129693708246, return_content: true, tail_lines: 200000}});
});

test('expired logs are counted, not fatal: 410 Gone', async () => {
  const ctx = fakeCtx({get_job_logs: fixture('get_job_logs-expired')});
  const {output} = await jobLog({repo: 'mchen6/countinghouse', jobId: '93100912193'}, ctx);
  assert.deepStrictEqual(output, {text: '', lines: 0, bytes: 0, expired: true, expiredStatus: 410, truncated: false});
});

test('a log that is not there counts as expired: 404 Not Found', async () => {
  const ctx = fakeCtx({get_job_logs: fixture('get_job_logs-notfound')});
  const {output} = await jobLog({repo: 'mchen6/countinghouse', jobId: '1'}, ctx);
  assert.deepStrictEqual(output, {text: '', lines: 0, bytes: 0, expired: true, expiredStatus: 404, truncated: false});
});

test('expiry is read from the error text in both recorded forms', () => {
  const jobForm = fixture('get_job_logs-expired').result.content[0].text;
  const runForm = body('get_job_logs-expired-run').logs[0].error;
  assert.strictEqual(expiryOf(jobForm), 410);
  assert.strictEqual(expiryOf(runForm), 410);
  assert.strictEqual(expiryOf(fixture('get_job_logs-notfound').result.content[0].text), 404);
  assert.strictEqual(expiryOf('failed to get job logs for job 1: unexpected status code: 500 Internal Server Error'), null);
  assert.strictEqual(expiryOf('rate limit: 4101 requests'), null);
});

test('any other error is a log unavailable, not an expiry', async () => {
  const other = {result: {isError: true, content: [{type: 'text', text: 'failed to get job logs for job 7: unexpected status code: 502 Bad Gateway'}]}};
  const ctx = fakeCtx({get_job_logs: other});
  await assert.rejects(jobLog({repo: 'mchen6/countinghouse', jobId: '7'}, ctx), (err) => err.code === 'LOG_UNAVAILABLE'
    && /502 Bad Gateway/.test(err.details.serverText)
    // the server's words ride in the details, not the message: the message says the status's class
    && !/Bad Gateway/.test(err.message) && /: a failure on GitHub's side \(502\); trying again may help$/.test(err.message));
});

// The recorded log, as if the server had cut it: original_length says 1539, fewer lines came.
const cut = (n) => {
  const b = body('get_job_logs-129693708246');
  const text = b.logs_content.split('\n').slice(-n).join('\n');
  return {result: {content: [{type: 'text', text: JSON.stringify({...b, logs_content: text})}]}};
};

test('a log cut short by the server says truncated', async () => {
  const ctx = fakeCtx({get_job_logs: cut(1000)});
  const {output} = await jobLog({repo: 'mchen6/countinghouse', jobId: '129693708246'}, ctx);
  assert.strictEqual(output.lines, 1000);
  assert.strictEqual(output.truncated, true);
  assert.strictEqual(output.expired, false);
});

test('a trailing newline is not a line', async () => {
  const b = body('get_job_logs-129693708246');
  const ended = {result: {content: [{type: 'text', text: JSON.stringify({...b, logs_content: b.logs_content + '\n'})}]}};
  const {output} = await jobLog({repo: 'mchen6/countinghouse', jobId: '129693708246'}, fakeCtx({get_job_logs: ended}));
  assert.deepStrictEqual([output.lines, output.truncated], [1539, false]);
});

test('jobLog validates its input', async () => {
  const ctx = fakeCtx({});
  const invalid = (err) => err.code === 'INPUT_REJECTED';
  for (const bad of [null, {}, {repo: 'a/b'}, {repo: 'a/b', jobId: 5}, {repo: 'a/b', jobId: '5a'}, {repo: 'a', jobId: '5'}]) {
    await assert.rejects(jobLog(bad, ctx), invalid, JSON.stringify(bad));
  }
  assert.strictEqual(ctx.calls.length, 0);
});

// From /code-review medium on PR #32.
test('without original_length, a log that fills the requested tail is truncated', async () => {
  const lines = (n) => Array.from({length: n}, (_, i) => `synthetic line ${i + 1}`).join('\n');
  const answer = (text) => ({result: {content: [{type: 'text', text: JSON.stringify({job_id: 1, logs_content: text, message: 'ok'})}]}});
  const full = await jobLog({repo: 'mchen6/countinghouse', jobId: '1'}, fakeCtx({get_job_logs: answer(lines(200000))}));
  assert.deepStrictEqual([full.output.lines, full.output.truncated], [200000, true]);
  const small = await jobLog({repo: 'mchen6/countinghouse', jobId: '1'}, fakeCtx({get_job_logs: answer(lines(20))}));
  assert.deepStrictEqual([small.output.lines, small.output.truncated], [20, false]);
});

// (the final pass on the packs, A12) A refused log names the status's cause.
test('a refused log names its cause', async () => {
  const ctx = fakeCtx({get_job_logs: {result: {content: [{type: 'text', text: 'failed to get job logs: unexpected status code: 401 Unauthorized'}], isError: true}}});
  await assert.rejects(jobLog({repo: 'o/r', jobId: '7'}, ctx), (err) => err.code === 'LOG_UNAVAILABLE' && /unavailable: the token was refused \(401/.test(err.message));
});

test('a status with no reason phrase still names its cause', async () => {
  const ctx = fakeCtx({get_job_logs: {result: {content: [{type: 'text', text: 'failed to get job logs: unexpected status code: 403'}], isError: true}}});
  await assert.rejects(jobLog({repo: 'o/r', jobId: '7'}, ctx), (err) => /unavailable: access denied \(403\): the token may not read Actions there/.test(err.message));
});

// The shipped rule: a log past retention or gone (410/404) is expired, in any
// form GitHub's status reaches the module in -- the log download's ("unexpected
// status code: 410"), GitHub's client's ("GET <url>: 410 <message> []", the
// step before it), "<url>: 404 Not Found", "<url>: 410 gone", "<url>: 404" --
// read as every refusal's status is (lib/remote.js statusOf); expiredStatus
// says which.
const Ajv2020 = require('ajv/dist/2020');
const validOutput = new Ajv2020({strict: false, allErrors: true}).compile(require('../schema.json').githubService.jobLog.output);
const refusedWith = (text) => ({result: {isError: true, content: [{type: 'text', text}]}});
async function quietly(fn) {
  const write = process.stderr.write;
  const lines = [];
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try { return {result: await fn(), lines}; } finally { process.stderr.write = write; }
}

test('a 410 or a 404 is an expiry in every form its status is read in, and says which', async () => {
  const cases = [
    ['failed to get job logs: GET https://github.invalid/repos/o/r/actions/jobs/7/logs: 410 Gone []', 410],
    ['failed to get job logs: GET https://github.invalid/repos/o/r/actions/jobs/7/logs: 410  []', 410],
    ['failed to get job logs: GET https://github.invalid/repos/o/r/actions/jobs/7/logs: 404 not found []', 404],
    ['failed to get job logs: GET https://github.invalid/repos/o/r/actions/jobs/7/logs: 404', 404],
    ['failed to get job logs: https://github.invalid/o/r/7: 404 Not Found', 404],
    ['failed to get job logs: https://github.invalid/o/r/7: 410 gone', 410],
    ['failed to get job logs: https://github.invalid/o/r/7: 404', 404],
    ['failed to get job logs: https://h.invalid:8443/o/r/7: 410 gone', 410],
    ['failed to get job logs for job 7: unexpected status code: 410', 410]
  ];
  for (const [text, status] of cases) {
    const {result: {output}, lines} = await quietly(() => jobLog({repo: 'o/r', jobId: '7'}, fakeCtx({get_job_logs: refusedWith(text)})));
    assert.deepStrictEqual(output, {text: '', lines: 0, bytes: 0, expired: true, expiredStatus: status, truncated: false}, text);
    assert.ok(validOutput(output), text);
    // (an expiry is an answer, not a refusal: no operator line)
    assert.deepStrictEqual(lines, [], text);
  }
});

// (the shipped rule is about the call: a 404 for a mistyped repository, or
// one the token cannot see, is an expiry too -- expiredStatus 404 says so)
test('a 404 for a repository that is not there is an expiry, with no operator line', async () => {
  const text = 'failed to get job logs: GET https://github.invalid/repos/o/typo/actions/jobs/7: 404 Not Found []';
  const {result: {output}, lines} = await quietly(() => jobLog({repo: 'o/typo', jobId: '7'}, fakeCtx({get_job_logs: refusedWith(text)})));
  assert.deepStrictEqual(output, {text: '', lines: 0, bytes: 0, expired: true, expiredStatus: 404, truncated: false});
  assert.deepStrictEqual(lines, []);
});

test('a 410 or 404 that is no status, and any other status, are not an expiry', async () => {
  const cases = [
    'failed to get job logs: GET https://github.invalid/repos/o/r/contents/404/a.js: EOF',
    'failed to read the log at line 410 of job 7',
    'failed to get job logs: https://github.invalid/repos/o/r/actions/jobs/410: EOF',
    'failed to get job logs: https://h.invalid:404/o/r/7: EOF',
    'failed to get job logs for job 7: 410 gone',
    'step failed at line 3:\n404 Not Found in cache',
    'failed to get job logs: GET https://github.invalid/repos/o/r/actions/jobs/7/logs: 403 Forbidden []',
    'failed to get job logs for job 7: unexpected status code: 502 Bad Gateway',
    // (the last status is the one: a 404 before a 502 is no expiry)
    'failed to get job logs: GET https://github.invalid/repos/o/r/actions/jobs/7/logs: 404 Not Found; then: 502 Bad Gateway []'
  ];
  for (const text of cases) {
    const {result: err, lines} = await quietly(() => jobLog({repo: 'o/r', jobId: '7'}, fakeCtx({get_job_logs: refusedWith(text)})).then(() => null, (e) => e));
    assert.ok(err != null && err.code === 'LOG_UNAVAILABLE', text);
    // (a refusal: one operator line, without the server's text)
    assert.strictEqual(lines.length, 1, text);
    assert.match(lines[0], /^GitHub answered jobLog with /, text);
    assert.ok(!lines[0].includes('github.invalid') && !lines[0].includes('line 410'), text);
  }
});

test('expiredStatus is required, only 410, 404 or null, and agrees with expired', () => {
  const base = {text: '', lines: 0, bytes: 0, expired: true, truncated: false};
  for (const status of [410, 404]) assert.ok(validOutput({...base, expiredStatus: status}), String(status));
  for (const status of [500, 403, '410', 0]) assert.ok(!validOutput({...base, expiredStatus: status}), String(status));
  assert.ok(!validOutput(base), 'without expiredStatus');
  // (and it agrees with expired)
  assert.ok(!validOutput({...base, expiredStatus: null}), 'expired without a status');
  assert.ok(!validOutput({...base, expired: false, expiredStatus: 410}), 'a status without expired');
  assert.ok(validOutput({...base, expired: false, expiredStatus: null}), 'not expired');
});
