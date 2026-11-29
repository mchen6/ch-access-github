'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {fakeCtx, fixture, body} = require('./fake-ctx');
const failedJobs = require('../handlers/githubService/failedJobs');
const {collectFailedJobs} = require('../lib/jobs');

test('failedJobs reads the nested jobs list and keeps only failed jobs with their steps', async () => {
  const ctx = fakeCtx({actions_list: fixture('list_workflow_jobs')});
  const {output} = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, ctx);
  assert.deepStrictEqual(output.jobs.map((j) => [j.jobId, j.name, j.conclusion]), [
    ['129693708246', 'test (26)', 'failure'],
    ['129693708268', 'test (24)', 'failure'],
    ['129693708323', 'test (24.15.0)', 'failure']
  ]);
  for (const j of output.jobs) {
    assert.deepStrictEqual(Object.keys(j), ['jobId', 'name', 'conclusion', 'steps']);
    for (const s of j.steps) assert.deepStrictEqual(Object.keys(s), ['name', 'conclusion']);
    assert.deepStrictEqual(j.steps.filter((s) => s.conclusion === 'failure').map((s) => s.name), ['Run functional tests']);
  }
  assert.deepStrictEqual(ctx.calls[0].args, {method: 'list_workflow_jobs', owner: 'mchen6', repo: 'countinghouse', resource_id: '42775507169', perPage: 100, page: 1});
});

test('a page shorter than total_count is followed by the next page', async () => {
  const all = body('list_workflow_jobs').jobs.jobs;
  // Page 1 is the recorded perPage 2 page; page 2 is the rest of the recorded list, in the same envelope.
  const page2 = {result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 4, jobs: all.slice(2)}})}]}};
  const ctx = fakeCtx({actions_list: (args) => (args.page === 1 ? fixture('list_workflow_jobs-page') : page2)});
  const jobs = await collectFailedJobs(ctx, {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 2);
  assert.strictEqual(jobs.length, 3);
  assert.deepStrictEqual(ctx.calls.map((c) => c.args.page), [1, 2]);
});

test('an empty page ends the walk even when total_count says more', async () => {
  const empty = {result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 9, jobs: []}})}]}};
  const ctx = fakeCtx({actions_list: (args) => (args.page === 1 ? fixture('list_workflow_jobs-page') : empty)});
  await collectFailedJobs(ctx, {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 2);
  assert.deepStrictEqual(ctx.calls.map((c) => c.args.page), [1, 2]);
});

// From /code-review medium on ch-access-github#1.
test('a jobs list without a numeric total_count is REMOTE_ANSWER_INVALID, never a short list', async () => {
  for (const total of [undefined, null, '4']) {
    const page = {result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: total, jobs: body('list_workflow_jobs-page').jobs.jobs}})}]}};
    await assert.rejects(collectFailedJobs(fakeCtx({actions_list: page}), {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 2), (e) => e.code === 'REMOTE_ANSWER_INVALID', JSON.stringify(total));
  }
});

test('failedJobs validates its input', async () => {
  const ctx = fakeCtx({});
  const invalid = (err) => err.code === 'INPUT_REJECTED';
  for (const bad of [null, {}, {repo: 'a/b'}, {repo: 'a/b', runId: 42}, {repo: 'a/b', runId: 'x1'}, {repo: 'ab', runId: '1'}]) {
    await assert.rejects(failedJobs(bad, ctx), invalid, JSON.stringify(bad));
  }
  assert.strictEqual(ctx.calls.length, 0);
});

// From /code-review medium on PR #32.
test('a job list longer than the page cap is an error, never a silent partial list', async () => {
  const page = fixture('list_workflow_jobs-page');
  const many = {result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 5000, jobs: body('list_workflow_jobs-page').jobs.jobs}})}]}};
  const ctx = fakeCtx({actions_list: (args) => (args.page === 1 ? page : many)});
  await assert.rejects(collectFailedJobs(ctx, {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 2), (err) => err.code === 'JOBS_INCOMPLETE');
});

// (the final pass on the packs, A12) The message names the status's cause.
test('a refused job listing names its cause', async () => {
  const ctx = fakeCtx({actions_list: {result: {content: [{type: 'text', text: 'failed to list workflow jobs: GET https://github.invalid/repos/o/r/actions/runs/5/jobs: 403 Forbidden []'}], isError: true}}});
  await assert.rejects(failedJobs({repo: 'o/r', runId: '5'}, ctx), (err) => err.code === 'REMOTE_FAILED' && /could not list the jobs of run 5: access denied \(403\)/.test(err.message));
});

// The attempt the jobs listed belong to: run_attempt, the same on every job
// listed (failed or not), or left out (no job, or jobs of more than one). A
// caller compares it with the attempt listRuns gave: a re-run that began
// between the two is a list of another attempt.
test('failedJobs says the latest attempt its jobs show, from every job listed; none with no job', async () => {
  const {output} = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: fixture('list_workflow_jobs')}));
  assert.strictEqual(output.attempt, 1);
  const page = (jobs) => ({result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: jobs.length, jobs}})}]}});
  const all = body('list_workflow_jobs').jobs.jobs;
  // (a re-run in progress: no job failed yet, every one at attempt 2)
  const running = all.map((j) => ({...j, conclusion: null, status: 'in_progress', run_attempt: 2}));
  const re = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: page(running)}));
  assert.deepStrictEqual([re.output.jobs, re.output.attempt], [[], 2]);
  const none = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: page([])}));
  assert.deepStrictEqual(Object.keys(none.output), ['jobs']);
  // (a re-run of failed jobs: the jobs not re-run keep the attempt before; the latest is the one shown)
  const mixed = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: page([all[0], {...all[1], run_attempt: 2}])}));
  assert.strictEqual(mixed.output.attempt, 2);
  // (an entry that is no job says nothing; the others still do)
  const holed = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: page([all[0], null, all[1]])}));
  assert.strictEqual(holed.output.attempt, 1);
  const odd = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: page(all.map((j) => ({...j, run_attempt: '1'})))}));
  assert.strictEqual(odd.output.attempt, undefined, 'a run_attempt that is no whole number says nothing');
});

test('failedJobs\' output, with and without an attempt, matches its schema', async () => {
  const Ajv2020 = require('ajv/dist/2020');
  const validate = new Ajv2020({allowUnionTypes: true}).compile(require('../schema.json').githubService.failedJobs.output);
  const {output} = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: fixture('list_workflow_jobs')}));
  assert.ok(validate(output), JSON.stringify(validate.errors));
  assert.ok(validate({jobs: []}));
});
