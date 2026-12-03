'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {fakeCtx, fixture, body} = require('./fake-ctx');
const listRuns = require('../handlers/githubService/listRuns');

const recorded = body('list_workflow_runs').workflow_runs;

test('listRuns maps the server\'s fields and never returns emails', async () => {
  const ctx = fakeCtx({actions_list: fixture('list_workflow_runs')});
  const {output} = await listRuns({repo: 'mchen6/countinghouse', limit: 50}, ctx);
  assert.strictEqual(output.runs.length, 50);
  const failed = output.runs.find((r) => r.runId === '42775507169');
  assert.deepStrictEqual(failed, {
    runId: '42775507169',
    conclusion: 'failure',
    commit: '5c23de037f76a066f7b40fbf9ba4c993ceed8c42',
    branch: 'r2-1-task1',
    createdAt: '2026-11-10T07:28:18Z',
    workflow: 'CI',
    event: 'pull_request',
    url: recorded.find((r) => r.id === 42775507169).html_url,
    attempt: 1,
    workflowId: String(recorded.find((r) => r.id === 42775507169).workflow_id)
  });
  for (const r of output.runs) assert.deepStrictEqual(Object.keys(r), ['runId', 'conclusion', 'commit', 'branch', 'createdAt', 'workflow', 'event', 'url', 'attempt', 'workflowId']);
  const text = JSON.stringify(output);
  assert.ok(!text.includes('removed@example.invalid'), 'no email passes through');
  assert.ok(!text.includes('Example Author'), 'no git identity name passes through');
  assert.ok(!text.includes('@'), 'nothing email-shaped at all');
  assert.deepStrictEqual(ctx.calls, [{address: 'remote:github/actions_list', args: {method: 'list_workflow_runs', owner: 'mchen6', repo: 'countinghouse', perPage: 50}}]);
});

test('listRuns keeps every workflow and GitHub\'s own conclusion', async () => {
  const ctx = fakeCtx({actions_list: fixture('list_workflow_runs')});
  const {output} = await listRuns({repo: 'mchen6/countinghouse', limit: 50}, ctx);
  const count = (w, c) => output.runs.filter((r) => r.workflow === w && r.conclusion === c).length;
  assert.deepStrictEqual([count('CI', 'success'), count('CI', 'cancelled'), count('CI', 'failure'), count('pages build and deployment', 'success')], [34, 4, 1, 11]);
});

test('listRuns passes a branch filter through', async () => {
  const ctx = fakeCtx({actions_list: fixture('list_workflow_runs')});
  await listRuns({repo: 'mchen6/countinghouse', branch: 'main', limit: 10}, ctx);
  assert.deepStrictEqual(ctx.calls[0].args, {method: 'list_workflow_runs', owner: 'mchen6', repo: 'countinghouse', perPage: 10, workflow_runs_filter: {branch: 'main'}});
});

test('listRuns validates its input', async () => {
  const ctx = fakeCtx({});
  const invalid = (err) => err.code === 'INPUT_REJECTED';
  for (const bad of [null, {}, {repo: 'mchen6', limit: 5}, {repo: 'a/b/c', limit: 5}, {repo: 'a/b', limit: 0}, {repo: 'a/b', limit: 301}, {repo: 'a/b', limit: 2.5}, {repo: 'a/b', limit: 5, branch: 3}, {repo: 'a/b', limit: 5, branch: ''}]) {
    await assert.rejects(listRuns(bad, ctx), invalid, JSON.stringify(bad));
  }
  assert.strictEqual(ctx.calls.length, 0);
});

// From /code-review medium on PR #32.
test('listRuns returns at most limit runs whatever the server sends', async () => {
  const ctx = fakeCtx({actions_list: fixture('list_workflow_runs')});
  const {output} = await listRuns({repo: 'mchen6/countinghouse', limit: 10}, ctx);
  assert.strictEqual(output.runs.length, 10);
  assert.strictEqual(output.runs[0].runId, String(body('list_workflow_runs').workflow_runs[0].id));
});

test('a second text part after the JSON does not spoil the answer', async () => {
  const r = fixture('list_workflow_runs').result;
  const withNote = {result: {...r, content: [...r.content, {type: 'text', text: 'note: more pages are available'}]}};
  const {output} = await listRuns({repo: 'mchen6/countinghouse', limit: 50}, fakeCtx({actions_list: withNote}));
  assert.strictEqual(output.runs.length, 50);
});

// The final pass on the packs (A12): only the message reaches the model, so
// it names the cause GitHub's status gives.
test('a refused listing names its cause: 404 (not found or no access), 401, 403, 429, 502', async () => {
  const answer = (status) => ({result: {content: [{type: 'text', text: `failed to list workflow runs: GET https://github.invalid/repos/o/r/actions/runs?per_page=5: ${status} []`}], isError: true}});
  const cases = [['404 Not Found', /not found, or the token cannot see it \(404\)/], ['401 Unauthorized', /the token was refused \(401: missing, expired or revoked\)/],
    ['403 Forbidden', /access denied \(403\): the token may not read Actions there, or a rate limit was hit/], ['429 Too Many Requests', /a rate limit was hit \(429\); wait before trying again$/], ['502 Bad Gateway', /could not list the runs of o\/r: a failure on GitHub's side \(502\); trying again may help$/]];
  for (const [status, said] of cases) {
    const ctx = fakeCtx({actions_list: answer(status)});
    await assert.rejects(listRuns({repo: 'o/r', limit: 5}, ctx), (err) => err.code === 'REMOTE_FAILED' && said.test(err.message), status);
  }
});

test('the status is the last the text gives, and a rate limit it names is said as one', async () => {
  const answer = (text) => ({result: {content: [{type: 'text', text}], isError: true}});
  const said = async (text) => listRuns({repo: 'o/r', limit: 5}, fakeCtx({actions_list: answer(text)})).catch((e) => e.message);
  assert.match(await said('rate limit: 401 requests left, 503 Service Unavailable'), /could not list the runs of o\/r: a rate limit was hit, with no status given; wait before trying again$/);
  assert.match(await said('GET https://github.invalid/repos/o/r/actions/runs: 403 API rate limit exceeded for user ID 1.'), /: a rate limit was hit \(403\); wait before trying again$/);
});

// A re-run keeps its run id, so a caller that remembers a run needs GitHub's
// attempt to know its jobs have changed. Only a real attempt number leaves.
const withAttempt = (value) => {
  const run = {...recorded[0]};
  if (value === undefined) delete run.run_attempt; else run.run_attempt = value;
  return {result: {content: [{type: 'text', text: JSON.stringify({total_count: 1, workflow_runs: [run]})}]}};
};
const runWith = async(value) => (await listRuns({repo: 'mchen6/countinghouse', limit: 1}, fakeCtx({actions_list: withAttempt(value)}))).output.runs[0];

test('listRuns gives GitHub\'s attempt when it is a whole number from 1', async () => {
  assert.strictEqual((await runWith(1)).attempt, 1);
  assert.strictEqual((await runWith(3)).attempt, 3);
  assert.strictEqual((await runWith(Number.MAX_SAFE_INTEGER)).attempt, Number.MAX_SAFE_INTEGER);
});

test('listRuns omits an attempt that is absent or malformed, never passing it through', async () => {
  for (const bad of [undefined, null, 0, -1, 1.5, '2', true, [2], {n: 2}, Number.MAX_SAFE_INTEGER + 1]) {
    const r = await runWith(bad);
    assert.ok(!('attempt' in r), `${JSON.stringify(bad)}: ${JSON.stringify(r)}`);
    assert.deepStrictEqual(Object.keys(r), ['runId', 'conclusion', 'commit', 'branch', 'createdAt', 'workflow', 'event', 'url', 'workflowId']);
  }
});

test('the output schema allows attempt as an optional whole number from 1', () => {
  const item = require('../schema.json').githubService.listRuns.output.properties.runs.items;
  assert.strictEqual(item.additionalProperties, false);
  assert.strictEqual(item.properties.attempt.type, 'integer');
  assert.strictEqual(item.properties.attempt.minimum, 1);
  assert.ok(!item.required.includes('attempt'));
});

// The event that started each run, so the pack can count only the runs a fork
// can't start: GitHub's own name for it, every run's kept
test('listRuns gives each run its event, as GitHub names it', async () => {
  const ctx = fakeCtx({actions_list: fixture('list_workflow_runs')});
  const {output} = await listRuns({repo: 'mchen6/countinghouse', limit: 50}, ctx);
  const count = {};
  for (const r of output.runs) count[r.event] = (count[r.event] || 0) + 1;
  assert.deepStrictEqual(count, {pull_request: 27, push: 12, dynamic: 11});
});

// Paging (up to 300 runs, in pages of 100: at most three calls). The first page is asked as a single listing always
// was (no page argument); the next ones name their page. A short page ends the listing; a run seen on an earlier
// page (new runs push older ones down between calls) is listed once.
const synthetic = (from, n) => Array.from({length: n}, (_, i) => ({
  id: 9000000000 - (from + i), head_sha: 'a'.repeat(40), created_at: '2026-11-10T07:28:18Z',
  html_url: `https://github.invalid/example/repo/actions/runs/${9000000000 - (from + i)}`, conclusion: 'success', name: 'CI', event: 'push', run_attempt: 1, workflow_id: 7
}));
const answer = (runs) => ({result: {content: [{type: 'text', text: JSON.stringify({total_count: 1000, workflow_runs: runs})}]}});
const pages = (byPage) => (args) => answer(byPage[(args.page || 1) - 1] || []);

test('listRuns pages past 100: three calls of 100 for 250, every run once, newest first', async () => {
  const ctx = fakeCtx({actions_list: pages([synthetic(0, 100), synthetic(100, 100), synthetic(200, 100)])});
  const {output} = await listRuns({repo: 'example/repo', limit: 250}, ctx);
  assert.strictEqual(output.runs.length, 250);
  assert.strictEqual(new Set(output.runs.map((r) => r.runId)).size, 250);
  assert.strictEqual(output.runs[0].runId, String(9000000000));
  assert.strictEqual(output.runs[249].runId, String(9000000000 - 249));
  assert.deepStrictEqual(ctx.calls.map((c) => c.args), [
    {method: 'list_workflow_runs', owner: 'example', repo: 'repo', perPage: 100},
    {method: 'list_workflow_runs', owner: 'example', repo: 'repo', perPage: 100, page: 2},
    {method: 'list_workflow_runs', owner: 'example', repo: 'repo', perPage: 100, page: 3}
  ]);
});

test('listRuns stops at a short page: a repository with fewer runs than asked is listed in the calls it needs', async () => {
  const two = fakeCtx({actions_list: pages([synthetic(0, 100), synthetic(100, 30)])});
  assert.strictEqual((await listRuns({repo: 'example/repo', limit: 300}, two)).output.runs.length, 130);
  assert.strictEqual(two.calls.length, 2);
  const one = fakeCtx({actions_list: pages([synthetic(0, 40)])});
  assert.strictEqual((await listRuns({repo: 'example/repo', limit: 300}, one)).output.runs.length, 40);
  assert.strictEqual(one.calls.length, 1);
});

test('listRuns lists a run once when new runs push it onto the next page between calls', async () => {
  // (two new runs started between the calls: page 2 begins with page 1's last two)
  const ctx = fakeCtx({actions_list: pages([synthetic(0, 100), synthetic(98, 100)])});
  const {output} = await listRuns({repo: 'example/repo', limit: 200}, ctx);
  assert.strictEqual(new Set(output.runs.map((r) => r.runId)).size, output.runs.length, 'no run twice');
  assert.strictEqual(output.runs.length, 198);
});

test('every page keeps the branch filter', async () => {
  const ctx = fakeCtx({actions_list: pages([synthetic(0, 100), synthetic(100, 100)])});
  await listRuns({repo: 'example/repo', branch: 'main', limit: 200}, ctx);
  assert.strictEqual(ctx.calls.length, 2);
  for (const c of ctx.calls) assert.deepStrictEqual(c.args.workflow_runs_filter, {branch: 'main'});
});

test('within one page, a run is taken as GitHub sent it; only one an earlier page listed is skipped', async () => {
  const twice = synthetic(0, 50);
  twice[1] = {...twice[0]};
  const ctx = fakeCtx({actions_list: pages([twice])});
  assert.strictEqual((await listRuns({repo: 'example/repo', limit: 50}, ctx)).output.runs.length, 50, 'as a single listing always was');
});

test('a run with no usable id is refused, never skipped as a repeat', async () => {
  const bad = synthetic(0, 100);
  delete bad[3].id;
  delete bad[4].id;
  const ctx = fakeCtx({actions_list: pages([bad])});
  await assert.rejects(listRuns({repo: 'example/repo', limit: 100}, ctx), (err) => err.code === 'REMOTE_ANSWER_INVALID' && /no usable id/.test(err.message));
});

test('listRuns takes a limit up to 300, never more', async () => {
  const ctx = fakeCtx({});
  await assert.rejects(listRuns({repo: 'a/b', limit: 301}, ctx), (err) => err.code === 'INPUT_REJECTED' && /from 1 to 300/.test(err.message));
  assert.strictEqual(ctx.calls.length, 0);
  const schema = require('../schema.json').githubService.listRuns.input.properties.limit;
  assert.deepStrictEqual([schema.minimum, schema.maximum], [1, 300]);
});

test('a later page that fails refuses the whole listing, never a part of it', async () => {
  const ctx = fakeCtx({actions_list: (args) => (args.page === 2
    ? {result: {isError: true, content: [{type: 'text', text: 'failed to list workflow runs: GET https://api.github.invalid/x: 502 Bad Gateway'}]}}
    : answer(synthetic(0, 100)))});
  await assert.rejects(listRuns({repo: 'example/repo', limit: 200}, ctx), (err) => err.code === 'REMOTE_FAILED');
});
