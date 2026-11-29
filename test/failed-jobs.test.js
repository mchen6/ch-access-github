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
  // (a listing read says what passed, none included)
  assert.deepStrictEqual([Object.keys(none.output), none.output.passed], [['jobs', 'passed'], {count: 0, names: []}]);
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

// The jobs that passed, by name: what an answer needs to say which legs passed, from the same listing (no other call).
// The scored batch's two runs, with their jobs as its criteria name them: walter201230/Python 33770867053 (three of four
// legs failed, run (3.12) passed) and exo-explore/exo 46102567344 (the arm leg failed, macos-26 and ubuntu-latest passed).
const pageOf = (jobs) => ({result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: jobs.length, jobs}})}]}});
const job = (id, name, conclusion, extra = {}) => ({id, name, conclusion, status: 'completed', run_attempt: 1, steps: [{name: 'Run', conclusion}], ...extra});
test('failedJobs says the jobs that passed, by name, as the listing gives them: the batch\'s walter201230 and exo shapes', async () => {
  const walter = await failedJobs({repo: 'walter201230/Python', runId: '33770867053'}, fakeCtx({actions_list: pageOf([
    job(1, 'run (3.10)', 'failure'), job(2, 'run (3.11)', 'failure'), job(3, 'run (3.12)', 'success'), job(4, 'run (3.13)', 'failure')])}));
  assert.deepStrictEqual(walter.output.jobs.map((j) => j.name), ['run (3.10)', 'run (3.11)', 'run (3.13)']);
  assert.deepStrictEqual(walter.output.passed, {count: 1, names: ['run (3.12)']});
  const exo = await failedJobs({repo: 'exo-explore/exo', runId: '46102567344'}, fakeCtx({actions_list: pageOf([
    job(5, 'Cluster scenarios (ubuntu-24.04-arm)', 'failure'), job(6, 'Cluster scenarios (macos-26)', 'success'), job(7, 'Cluster scenarios (ubuntu-latest)', 'success')])}));
  assert.deepStrictEqual(exo.output.passed, {count: 2, names: ['Cluster scenarios (macos-26)', 'Cluster scenarios (ubuntu-latest)']});
});

test('passed: only success counts; the first 50 named, all counted; a name whole, as a failed job\'s is (redaction comes before any cut, in the pack); the same name once; one that is no job or no name says nothing', async () => {
  const many = Array.from({length: 60}, (x, i) => job(100 + i, `leg ${i}`, 'success'));
  const others = [job(1, 'skipped one', 'skipped'), job(2, 'cancelled one', 'cancelled'), job(3, 'neutral one', 'neutral'), job(4, 'failed one', 'failure')];
  const {output} = await failedJobs({repo: 'a/b', runId: '1'}, fakeCtx({actions_list: pageOf([...others, ...many])}));
  assert.deepStrictEqual([output.passed.count, output.passed.names.length, output.passed.names[0], output.passed.names[49]], [60, 50, 'leg 0', 'leg 49']);
  const long = await failedJobs({repo: 'a/b', runId: '1'}, fakeCtx({actions_list: pageOf([job(1, 'x'.repeat(300), 'success'), job(2, 'twice', 'success'), job(3, 'twice', 'success'),
    null, job(4, '', 'success'), job(5, 7, 'success')])}));
  assert.deepStrictEqual(long.output.passed, {count: 2, names: ['x'.repeat(300), 'twice']});
});

test('failedJobs\' output with passed matches its schema', async () => {
  const Ajv2020 = require('ajv/dist/2020');
  const validate = new Ajv2020({allowUnionTypes: true}).compile(require('../schema.json').githubService.failedJobs.output);
  const {output} = await failedJobs({repo: 'a/b', runId: '1'}, fakeCtx({actions_list: pageOf([job(1, 'ok', 'success'), job(2, 'bad', 'failure')])}));
  assert.ok(validate(output), JSON.stringify(validate.errors));
  assert.ok(!validate({...output, passed: {count: 1, names: ['ok'], extra: 1}}), 'nothing else in passed');
});


// One attempt's jobs (attempt, optional): GitHub's listing filtered "all" holds every attempt's jobs, each with its
// run_attempt, and the answer keeps that attempt's alone -- its failed jobs, what passed, and the attempt. The scored batch's
// mkdocs-material shape: run 39057409638 re-run to attempt 2 (passed); at attempt 1 "Build documentation" passed too.
test('failedJobs at an attempt: asks filter "all", keeps that attempt\'s jobs only; mkdocs-material\'s attempt 1 shows the job passed', async () => {
  const ctx = fakeCtx({actions_list: pageOf([job(1, 'Build documentation', 'success', {run_attempt: 1}), job(2, 'Build documentation', 'success', {run_attempt: 2})])});
  const {output} = await failedJobs({repo: 'squidfunk/mkdocs-material', runId: '39057409638', attempt: 1}, ctx);
  assert.deepStrictEqual(output, {jobs: [], passed: {count: 1, names: ['Build documentation']}, attempt: 1});
  assert.deepStrictEqual(ctx.calls[0].args, {method: 'list_workflow_jobs', owner: 'squidfunk', repo: 'mkdocs-material', resource_id: '39057409638',
    workflow_jobs_filter: {filter: 'all'}, perPage: 100, page: 1});
  // (the twin: that attempt failed the job)
  const twin = await failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: pageOf([job(1, 'Build documentation', 'failure', {run_attempt: 1}), job(2, 'Build documentation', 'success', {run_attempt: 2})])}));
  assert.deepStrictEqual([twin.output.jobs.map((j) => [j.jobId, j.name]), twin.output.passed, twin.output.attempt], [[['1', 'Build documentation']], {count: 0, names: []}, 1]);
  // (none ran at that attempt: the attempt said is the one they show, never the one asked)
  const none = await failedJobs({repo: 'a/b', runId: '1', attempt: 3}, fakeCtx({actions_list: pageOf([job(1, 'x', 'failure', {run_attempt: 1}), job(2, 'y', 'success', {run_attempt: 2})])}));
  assert.deepStrictEqual([none.output.jobs.map((j) => j.name), none.output.passed, none.output.attempt], [['x'], {count: 1, names: ['y']}, 2]);
  const empty = await failedJobs({repo: 'a/b', runId: '1', attempt: 3}, fakeCtx({actions_list: pageOf([])}));
  assert.deepStrictEqual(empty.output, {jobs: [], passed: {count: 0, names: []}});
  // (a job with no whole run_attempt in an "all" listing: the listing is invalid, never read as some attempt's)
  for (const bad of ['3', null, undefined, 0, 1.5]) {
    const listing = pageOf([job(1, 'x', 'failure', {run_attempt: 1}), job(2, 'y', 'success', {run_attempt: bad})]);
    await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: listing})), (e) => e.code === 'REMOTE_ANSWER_INVALID', String(bad));
  }
  // (without attempt: no filter sent, GitHub's latest)
  const latest = fakeCtx({actions_list: pageOf([job(1, 'x', 'success')])});
  await failedJobs({repo: 'a/b', runId: '1'}, latest);
  assert.ok(!('workflow_jobs_filter' in latest.calls[0].args));
});

test('an "all" listing of two pages: each page asked with the filter, the attempt kept across both, every page one call', async () => {
  const first = Array.from({length: 100}, (_, i) => job(i + 1, `leg ${i}`, 'success', {run_attempt: 1}));
  const second = [job(201, 'leg 0', 'failure', {run_attempt: 2}), job(202, 'late', 'failure', {run_attempt: 1})];
  const page = (jobs) => ({result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 102, jobs}})}]}});
  const ctx = fakeCtx({actions_list: (args) => (args.page === 1 ? page(first) : page(second))});
  const {output} = await failedJobs({repo: 'a/b', runId: '1', attempt: 1}, ctx);
  assert.deepStrictEqual(ctx.calls.map((c) => [c.args.page, c.args.workflow_jobs_filter.filter]), [[1, 'all'], [2, 'all']]);
  assert.deepStrictEqual([output.jobs.map((j) => j.name), output.passed.count, output.attempt], [['late'], 100, 1]);
});

test('failedJobs refuses an attempt that is no whole number from 1', async () => {
  const ctx = fakeCtx({});
  for (const attempt of [0, -1, 1.5, '1', null, 2 ** 53]) {
    await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt}, ctx), (e) => e.code === 'INPUT_REJECTED', String(attempt));
  }
  assert.strictEqual(ctx.calls.length, 0);
  const Ajv2020 = require('ajv/dist/2020');
  const validate = new Ajv2020({allowUnionTypes: true}).compile(require('../schema.json').githubService.failedJobs.input);
  assert.ok(validate({repo: 'a/b', runId: '1', attempt: 2}), JSON.stringify(validate.errors));
  assert.ok(!validate({repo: 'a/b', runId: '1', attempt: 0}));
});

// From /code-review medium on the attempt read: an attempt's jobs are the ones GitHub would have listed as its latest --
// for each job name, the job at the highest attempt up to it -- so a job not re-run at that attempt still counts there.
test('failedJobs at an attempt: a job not re-run there is still that attempt\'s, at the attempt it last ran', async () => {
  // attempt 1 failed A and B; attempt 2 re-ran B alone (passed); attempt 3 re-ran the failed ones (all passed)
  const listing = pageOf([job(1, 'A', 'failure', {run_attempt: 1}), job(2, 'B', 'failure', {run_attempt: 1}), job(3, 'B', 'success', {run_attempt: 2}),
    job(4, 'A', 'success', {run_attempt: 3}), job(5, 'B', 'success', {run_attempt: 3})]);
  const at2 = await failedJobs({repo: 'a/b', runId: '1', attempt: 2}, fakeCtx({actions_list: listing}));
  assert.deepStrictEqual([at2.output.jobs.map((j) => [j.jobId, j.name]), at2.output.passed, at2.output.attempt], [[['1', 'A']], {count: 1, names: ['B']}, 2]);
  const at1 = await failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: listing}));
  assert.deepStrictEqual([at1.output.jobs.map((j) => j.name), at1.output.attempt], [['A', 'B'], 1]);
  // (an attempt no job ran at says no attempt, whatever ran before it)
  const at4 = await failedJobs({repo: 'a/b', runId: '1', attempt: 4}, fakeCtx({actions_list: listing}));
  assert.strictEqual(at4.output.attempt, 3, 'the highest attempt it shows, never the one asked');
});
