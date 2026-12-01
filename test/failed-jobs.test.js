'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {fakeCtx, fixture, body} = require('./fake-ctx');
const failedJobs = require('../handlers/githubService/failedJobs');
const {collectFailedJobs, collectJobs} = require('../lib/jobs');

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

test('a list that can\'t be said whole is refused, the walk ended there: never a partial list, or an attempt from one', async () => {
  const all = body('list_workflow_jobs').jobs.jobs;
  const at = (jobs, total) => ({result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: total, jobs}})}]}});
  const where = {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'};
  const id = (j, n) => ({...j, id: n});
  for (const [what, pages, why] of [
    ['an empty page before total_count', [at([id(all[0], 1)], 9), at([], 9)], /a page ended before their total_count/],
    ['a short page before total_count', [at([id(all[0], 1)], 3)], /a page ended before their total_count/],
    ['total_count changed', [at([id(all[0], 1)], 2), at([id(all[1], 2)], 3)], /their total_count changed/],
    ['a job listed twice', [at([id(all[0], 1)], 2), at([id(all[0], 1)], 2)], /a job listed twice/],
    ['more jobs than total_count', [at([id(all[0], 1), id(all[1], 2)], 1)], /more jobs than their total_count/]]) {
    const ctx = fakeCtx({actions_list: (args) => pages[Math.min(args.page, pages.length) - 1]});
    // (a short page: one job where a page holds two, total_count 3 -- not empty, short)
    const perPage = what === 'more jobs than total_count' || what === 'a short page before total_count' ? 2 : 1;
    await assert.rejects(collectJobs(ctx, where, perPage), (err) => err.code === 'REMOTE_ANSWER_INVALID' && why.test(err.message), what);
    await assert.rejects(collectFailedJobs(fakeCtx({actions_list: (args) => pages[Math.min(args.page, pages.length) - 1]}), where, perPage), (err) => err.code === 'REMOTE_ANSWER_INVALID', `${what}: the jobs alone too`);
  }
  // (the walk ends where it was refused)
  const ctx = fakeCtx({actions_list: (args) => (args.page === 1 ? at([id(all[0], 1)], 9) : at([], 9))});
  await assert.rejects(collectJobs(ctx, where, 1));
  assert.deepStrictEqual(ctx.calls.map((c) => c.args.page), [1, 2]);
  // (jobs without an id, passed ones, are not taken for one job listed twice)
  const ok = [{...all[0], conclusion: 'success'}, {...all[1], conclusion: 'success'}];
  const {id: a, ...noId0} = ok[0];
  const {id: b, ...noId1} = ok[1];
  assert.ok(a != null && b != null);
  const whole = await collectJobs(fakeCtx({actions_list: at([noId0, noId1], 2)}), where, 100);
  assert.strictEqual(whole.attempt, 1);
});

test('more jobs than the pages hold is known from the first page: JOBS_INCOMPLETE after one call', async () => {
  const all = body('list_workflow_jobs').jobs.jobs;
  const ctx = fakeCtx({actions_list: {result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 5000, jobs: all}})}]}}});
  await assert.rejects(collectJobs(ctx, {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 100), (err) => err.code === 'JOBS_INCOMPLETE');
  assert.strictEqual(ctx.calls.length, 1);
});

test('a failed job without an id is refused, as one without a name is: its id names its log', async () => {
  const all = body('list_workflow_jobs').jobs.jobs;
  const failed = all.find((j) => j.conclusion === 'failure');
  assert.ok(failed != null);
  const {id, ...noId} = failed;
  for (const bad of [noId, {...failed, id: null}, {...failed, id: 'x'}, {...failed, id: 0}]) {
    const ctx = fakeCtx({actions_list: {result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 1, jobs: [bad]}})}]}}});
    await assert.rejects(collectJobs(ctx, {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 100), (err) => err.code === 'REMOTE_ANSWER_INVALID' && /a failed job that has no id/.test(err.message), JSON.stringify(bad.id));
  }
});

test('the jobs alone (collectFailedJobs) read no run_attempt', async () => {
  const all = body('list_workflow_jobs').jobs.jobs;
  const ctx = fakeCtx({actions_list: {result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: all.length, jobs: all.map((j) => ({...j, run_attempt: '1'}))}})}]}}});
  assert.ok(Array.isArray(await collectFailedJobs(ctx, {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 100)));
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
  // (page 1 says 4, page 2 says 5000: the pages disagree, refused, never a
  // partial list; a total past the pages on page 1 is JOBS_INCOMPLETE, below)
  await assert.rejects(collectFailedJobs(ctx, {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 2), (err) => err.code === 'REMOTE_ANSWER_INVALID' && /total_count changed/.test(err.message));
});

// (the final pass on the packs, A12) The message names the status's cause.
test('a refused job listing names its cause', async () => {
  const ctx = fakeCtx({actions_list: {result: {content: [{type: 'text', text: 'failed to list workflow jobs: GET https://github.invalid/repos/o/r/actions/runs/5/jobs: 403 Forbidden []'}], isError: true}}});
  await assert.rejects(failedJobs({repo: 'o/r', runId: '5'}, ctx), (err) => err.code === 'REMOTE_FAILED' && /could not list the jobs of run 5: access denied \(403\)/.test(err.message));
});

// The latest attempt the jobs listed show: the highest run_attempt among
// them, failed or not (after "Re-run failed jobs" the jobs not re-run keep the
// attempt before), or left out when no job is listed. A listing with any entry
// that has no whole run_attempt is refused: the highest of the rest could be
// a lower bound passed off as the latest. A caller compares the attempt with
// the one listRuns gave: a re-run that began between the two is a list of
// another attempt.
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
  assert.deepStrictEqual([Object.keys(none.output), none.output.passed], [['jobs', 'cancelledJobs', 'cancelledCount', 'passed'], {count: 0, names: []}]);
  // (a re-run of failed jobs: the jobs not re-run keep the attempt before; the latest is the one shown)
  const mixed = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: page([all[0], {...all[1], run_attempt: 2}])}));
  assert.strictEqual(mixed.output.attempt, 2);
});

test('a listing with any entry lacking a whole run_attempt is refused, never a lower bound for the latest', async () => {
  const page = (jobs) => ({result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: jobs.length, jobs}})}]}});
  const all = body('list_workflow_jobs').jobs.jobs;
  const {run_attempt: dropped, ...noAttempt} = all[1];
  assert.strictEqual(dropped, 1);
  for (const [what, jobs] of [['an entry that is no job', [all[0], null, all[1]]], ['a job without run_attempt', [all[0], noAttempt]],
    ['a string', [all[0], {...all[1], run_attempt: '2'}]], ['zero', [{...all[0], run_attempt: 0}]], ['a fraction', [{...all[0], run_attempt: 1.5}]],
    ['every one malformed', all.map((j) => ({...j, run_attempt: '1'}))]]) {
    await assert.rejects(failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: page(jobs)})),
      (err) => err.code === 'REMOTE_ANSWER_INVALID' && /without a whole run_attempt/.test(err.message), what);
  }
});

test('the latest attempt across pages: a later page\'s higher attempt is the one said', async () => {
  const all = body('list_workflow_jobs').jobs.jobs;
  const at = (jobs, total) => ({result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: total, jobs}})}]}});
  const ctx = fakeCtx({actions_list: (args) => (args.page === 1 ? at([all[0]], 2) : at([{...all[1], run_attempt: 3}], 2))});
  const got = await collectJobs(ctx, {owner: 'mchen6', repo: 'countinghouse', runId: '42775507169'}, 1);
  assert.strictEqual(got.attempt, 3);
  // (and through the handler, its pages full at 100)
  const full = (n, attempt) => Array.from({length: 100}, (_, k) => ({...all[0], id: n * 1000 + k, run_attempt: attempt}));
  const handlerCtx = fakeCtx({actions_list: (args) => (args.page === 1 ? at(full(1, 1), 101) : at([{...all[1], id: 9999, run_attempt: 3}], 101))});
  const {output} = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, handlerCtx);
  assert.strictEqual(output.attempt, 3);
});

test('failedJobs\' output, with and without an attempt, matches its schema', async () => {
  const Ajv2020 = require('ajv/dist/2020');
  const validate = new Ajv2020({allowUnionTypes: true}).compile(require('../schema.json').githubService.failedJobs.output);
  const {output} = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: fixture('list_workflow_jobs')}));
  assert.ok(validate(output), JSON.stringify(validate.errors));
  // (the handler's own answer with no job listed, not a literal)
  const page = {result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 0, jobs: []}})}]}};
  const none = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: page}));
  // (a listing read whole says what passed, none included)
  assert.deepStrictEqual(none.output, {jobs: [], cancelledJobs: [], cancelledCount: 0, passed: {count: 0, names: []}});
  assert.ok(validate(none.output), JSON.stringify(validate.errors));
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
  // (no other call: the same one listing)
  const ctx = fakeCtx({actions_list: pageOf([job(5, 'a', 'failure'), job(6, 'b', 'success')])});
  await failedJobs({repo: 'a/b', runId: '1'}, ctx);
  assert.strictEqual(ctx.calls.length, 1);
});

test('passed: only success counts; the first 50 named, all counted; a name whole, as a failed job\'s is (redaction comes before any cut, in the pack); the same name once; one with no name is counted, not named', async () => {
  const many = Array.from({length: 60}, (x, i) => job(100 + i, `leg ${i}`, 'success'));
  const others = [job(1, 'skipped one', 'skipped'), job(2, 'cancelled one', 'cancelled'), job(3, 'neutral one', 'neutral'), job(4, 'failed one', 'failure')];
  const {output} = await failedJobs({repo: 'a/b', runId: '1'}, fakeCtx({actions_list: pageOf([...others, ...many])}));
  assert.deepStrictEqual([output.passed.count, output.passed.names.length, output.passed.names[0], output.passed.names[49]], [60, 50, 'leg 0', 'leg 49']);
  // (an entry that is no job refuses the whole listing: #18's rule, tested there)
  const long = await failedJobs({repo: 'a/b', runId: '1'}, fakeCtx({actions_list: pageOf([job(1, 'x'.repeat(300), 'success'), job(2, 'twice', 'success'), job(3, 'twice', 'success'),
    job(4, '', 'success'), job(5, 7, 'success')])}));
  // (five jobs passed; two have no name to show, and one name is two jobs)
  assert.deepStrictEqual(long.output.passed, {count: 5, names: ['x'.repeat(300), 'twice']});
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
  assert.deepStrictEqual(output, {jobs: [], cancelledJobs: [], cancelledCount: 0, passed: {count: 1, names: ['Build documentation']}, attempt: 1});
  assert.deepStrictEqual(ctx.calls[0].args, {method: 'list_workflow_jobs', owner: 'squidfunk', repo: 'mkdocs-material', resource_id: '39057409638',
    workflow_jobs_filter: {filter: 'all'}, perPage: 100, page: 1});
  // (the twin: that attempt failed the job)
  const twin = await failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: pageOf([job(1, 'Build documentation', 'failure', {run_attempt: 1}), job(2, 'Build documentation', 'success', {run_attempt: 2})])}));
  assert.deepStrictEqual([twin.output.jobs.map((j) => [j.jobId, j.name]), twin.output.passed, twin.output.attempt], [[['1', 'Build documentation']], {count: 0, names: []}, 1]);
  // (none ran at that attempt, or none at all: refused, never answered with what ran before it)
  // (an every-attempt listing: y failed at 1, re-run and passed at 2)
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 3}, fakeCtx({actions_list: pageOf([job(1, 'x', 'failure', {run_attempt: 1}), job(3, 'y', 'failure', {run_attempt: 1}), job(2, 'y', 'success', {run_attempt: 2})])})),
    (e) => e.code === 'ATTEMPT_NOT_FOUND');
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 3}, fakeCtx({actions_list: pageOf([])})), (e) => e.code === 'ATTEMPT_NOT_FOUND');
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
  // (an attempt no job ran at is refused: never answered with another attempt's jobs)
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 4}, fakeCtx({actions_list: listing})),
    (e) => e.code === 'ATTEMPT_NOT_FOUND' && /run 1 shows no job at attempt 4/.test(e.message));
});

// From /code-review medium on the attempt read: a job is matched across attempts by its name, so where a name is more
// than one job, an attempt holds them all only when it re-ran as many of them as the attempt before ran; re-run in part,
// which of them it re-ran can't be told, and the attempt is refused (ATTEMPT_NOT_SAID), never answered with one dropped.
// Re-run all, every one of them is that attempt's.
test('at an attempt, same-named jobs re-run in part are refused; re-run all, all are kept', async () => {
  const part = pageOf([job(1, 'build', 'success', {run_attempt: 1}), job(2, 'build', 'failure', {run_attempt: 1}), job(3, 'build', 'success', {run_attempt: 2})]);
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 2}, fakeCtx({actions_list: part})),
    (e) => e.code === 'ATTEMPT_NOT_SAID' && /run 1's attempt 2 can't be told from its jobs: 2 jobs share one name, and attempt 2 ran 1 of them/.test(e.message));
  // (attempt 1 is said: nothing after it is read)
  const at1 = await failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: part}));
  assert.deepStrictEqual([at1.output.jobs.map((j) => j.jobId), at1.output.passed.count], [['2'], 1]);
  const all = pageOf([job(1, 'build', 'success', {run_attempt: 1}), job(2, 'build', 'failure', {run_attempt: 1}),
    job(3, 'build', 'success', {run_attempt: 2}), job(4, 'build', 'failure', {run_attempt: 2})]);
  const at2 = await failedJobs({repo: 'a/b', runId: '1', attempt: 2}, fakeCtx({actions_list: all}));
  assert.deepStrictEqual([at2.output.jobs.map((j) => j.jobId), at2.output.passed.count, at2.output.attempt], [['4'], 1, 2]);
});

// (a job with no name can't be matched across attempts at all: nameless jobs at more than one attempt up to the one
// asked are refused; at one attempt only, each is counted)
test('at an attempt, nameless jobs at more than one attempt are refused; at one, each is counted', async () => {
  const two = pageOf([job(1, undefined, 'success', {run_attempt: 1}), job(2, 'A', 'failure', {run_attempt: 1}), job(3, 'A', 'success', {run_attempt: 2}),
    job(4, undefined, 'success', {run_attempt: 2})]);
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 2}, fakeCtx({actions_list: two})),
    (e) => e.code === 'ATTEMPT_NOT_SAID' && /jobs with no name ran at more than one attempt/.test(e.message));
  const one = pageOf([job(1, undefined, 'success', {run_attempt: 1}), job(5, undefined, 'success', {run_attempt: 1}), job(2, 'A', 'failure', {run_attempt: 1}),
    job(3, 'A', 'success', {run_attempt: 2})]);
  const at2 = await failedJobs({repo: 'a/b', runId: '1', attempt: 2}, fakeCtx({actions_list: one}));
  assert.deepStrictEqual([at2.output.jobs, at2.output.passed.count], [[], 3]);
});

// With #18's rule: a list that can't be said whole is refused, so no partial passed is ever said.
test('a list that cannot be said whole says no passed: it is refused', async () => {
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1'}, fakeCtx({actions_list: pageOf([job(1, 'a', 'success'), job(1, 'a', 'success')])})),
    (e) => e.code === 'REMOTE_ANSWER_INVALID' && /a job listed twice/.test(e.message));
});

// The attempt read under #18's rule: an "all" listing that can't be said whole is refused, so the pack never takes it
// for a record of that attempt.
test('at an attempt, an "all" listing that cannot be said whole is refused, never read as that attempt\'s', async () => {
  const doubled = pageOf([job(1, 'A', 'failure', {run_attempt: 1}), job(1, 'A', 'failure', {run_attempt: 1}), job(2, 'A', 'success', {run_attempt: 2})]);
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: doubled})), (e) => e.code === 'REMOTE_ANSWER_INVALID' && /listed twice/.test(e.message));
  const short = (args) => ({result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 5, jobs: args.page === 1 ? [job(1, 'A', 'failure', {run_attempt: 1})] : []}})}]}});
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: short})), (e) => e.code === 'REMOTE_ANSWER_INVALID' && /ended before/.test(e.message));
});

// From /code-review medium on passed: count is how many jobs passed, not how many names (two of one name -- same-named
// jobs of two called workflows -- are two); names lists each name once. A name may be both a passed and a failed job's.
test('passed counts the jobs that passed, a name listed once; a name may be both a passed and a failed job\'s', async () => {
  const {output} = await failedJobs({repo: 'a/b', runId: '1'}, fakeCtx({actions_list: pageOf([job(1, 'test', 'success'), job(2, 'test', 'success'), job(3, 'test', 'failure'), job(4, 'lint', 'success')])}));
  assert.deepStrictEqual([output.passed, output.jobs.map((j) => j.name)], [{count: 3, names: ['test', 'lint']}, ['test']]);
});

// From the review of the attempt read: a listing that isn't every attempt's -- a server that dropped the filter answers
// each job's latest only -- would read as an earlier attempt's record. Where any job is above attempt 1, some name must
// show at two attempts (the listing holds more than the latest), or it is refused, never read as that attempt's.
test('at an attempt, a listing that shows each job at one attempt only, some above 1, is refused: not every attempt\'s', async () => {
  // ("re-run failed jobs" of X, as the latest listing gives it: X at 2, Y kept at 1)
  const latestOnly = pageOf([job(1, 'X', 'failure', {run_attempt: 2}), job(2, 'Y', 'success', {run_attempt: 1})]);
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: latestOnly})),
    (e) => e.code === 'REMOTE_ANSWER_INVALID' && /not every attempt's/.test(e.message));
  // (every attempt's: X at 1 and at 2)
  const all = pageOf([job(3, 'X', 'failure', {run_attempt: 1}), job(1, 'X', 'failure', {run_attempt: 2}), job(2, 'Y', 'success', {run_attempt: 1})]);
  const at1 = await failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: all}));
  assert.deepStrictEqual([at1.output.jobs.map((j) => j.jobId), at1.output.attempt], [['3'], 1]);
});

// (an entry that is no job refuses the listing at an attempt too, as it does without one)
test('at an attempt, an entry that is no object refuses the listing', async () => {
  for (const bad of [null, 'x', 3]) {
    const listing = pageOf([job(1, 'A', 'failure', {run_attempt: 1}), bad]);
    await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: listing})), (e) => e.code === 'REMOTE_ANSWER_INVALID', String(bad));
  }
});

// (the page limit at an attempt: every attempt's jobs count together, and the message says so)
test('at an attempt, more jobs than the pages hold says every attempt\'s jobs count together', async () => {
  const big = (args) => ({result: {content: [{type: 'text', text: JSON.stringify({jobs: {total_count: 1001, jobs: [job(args.page, 'A', 'failure', {run_attempt: 1})]}})}]}});
  await assert.rejects(failedJobs({repo: 'a/b', runId: '1', attempt: 1}, fakeCtx({actions_list: big})),
    (e) => e.code === 'JOBS_INCOMPLETE' && /run 1's attempts together have more jobs than 10 pages of 100 hold/.test(e.message));
});

// A run cancelled -- by a person, by a later push (cancel-in-progress), or at a job's timeout-minutes, which GitHub
// says the same way -- has jobs that are cancelled, not failed: listed apart (cancelledJobs), with when each started
// and ended and every step's conclusion, from the same listing, so a pack can give the evidence. `jobs` is unchanged.
// The recorded run: ch-local 46714454094, re-run once; at attempt 1 its upgrade-chain (windows-latest, 24) job was
// cancelled at 60 min (the listing of every attempt, read at attempt 1).
test('failedJobs lists a cancelled run\'s cancelled jobs apart, with their times and steps; jobs and passed as before', async () => {
  const ctx = fakeCtx({actions_list: fixture('list_workflow_jobs-cancelled')});
  const {output} = await failedJobs({repo: 'mchen6/ch-local', runId: '46714454094', attempt: 1}, ctx);
  assert.deepStrictEqual([output.jobs, output.passed.count, output.attempt, output.cancelledCount], [[], 10, 1, 1]);
  const c = output.cancelledJobs[0];
  assert.deepStrictEqual(Object.keys(c), ['jobId', 'name', 'startedAt', 'completedAt', 'steps']);
  assert.deepStrictEqual([c.jobId, c.name, c.startedAt, c.completedAt], ['142882581785', 'upgrade-chain (windows-latest, 24)', '2026-12-01T18:25:00Z', '2026-12-01T19:25:13Z']);
  assert.deepStrictEqual(c.steps.filter((st) => st.conclusion === 'cancelled').map((st) => st.name), ['Upgrade chain test (offline)']);
  for (const st of c.steps) assert.deepStrictEqual(Object.keys(st), ['name', 'conclusion']);
  assert.deepStrictEqual(ctx.calls[0].args.workflow_jobs_filter, {filter: 'all'});
  const Ajv2020 = require('ajv/dist/2020');
  const validate = new Ajv2020({allowUnionTypes: true}).compile(require('../schema.json').githubService.failedJobs.output);
  assert.ok(validate(output), JSON.stringify(validate.errors));
  // (its latest attempt passed: no cancelled job)
  const latest = await failedJobs({repo: 'mchen6/ch-local', runId: '46714454094', attempt: 2}, fakeCtx({actions_list: fixture('list_workflow_jobs-cancelled')}));
  assert.deepStrictEqual([latest.output.cancelledJobs, latest.output.cancelledCount], [[], 0]);
  // (a run with no cancelled job lists none)
  const failedRun = await failedJobs({repo: 'mchen6/countinghouse', runId: '42775507169'}, fakeCtx({actions_list: fixture('list_workflow_jobs')}));
  assert.deepStrictEqual([failedRun.output.cancelledJobs, failedRun.output.cancelledCount], [[], 0]);
});

test('a cancelled job without a name or an id is left out, never the answer refused: counted; a time that is no UTC time is null', async () => {
  const where = {repo: 'mchen6/ch-local', runId: '46714454094'};
  const t = {started_at: '2026-12-01T18:25:00Z', completed_at: '2026-12-01T19:25:13Z'};
  const failed = job(9, 'test', 'failure');
  for (const [what, extra] of [['no name', {name: ''}], ['no id', {id: undefined}]]) {
    const {output} = await failedJobs(where, fakeCtx({actions_list: pageOf([failed, job(7, 'deploy', 'cancelled', {...t, ...extra})])}));
    assert.deepStrictEqual([output.jobs.length, output.cancelledJobs, output.cancelledCount], [1, [], 1], what);
  }
  for (const bad of [null, 17, 'yesterday', '2026-12-01', '2026-13-45T99:99:99Z', '2026-02-30T10:00:00Z', '2026-12-01T18:25:00+00:00']) {
    const {output} = await failedJobs(where, fakeCtx({actions_list: pageOf([job(7, 'deploy', 'cancelled', {started_at: bad, completed_at: bad})])}));
    assert.deepStrictEqual([output.cancelledJobs[0].startedAt, output.cancelledJobs[0].completedAt], [null, null], String(bad));
  }
});

test('a whole matrix cancelled: the first 20 listed, cancelledCount says all', async () => {
  const jobs = Array.from({length: 25}, (_, k) => job(100 + k, `test (${k})`, 'cancelled', {started_at: '2026-12-01T18:25:00Z', completed_at: '2026-12-01T18:30:00Z'}));
  const {output} = await failedJobs({repo: 'mchen6/ch-local', runId: '46714454094'}, fakeCtx({actions_list: pageOf(jobs)}));
  assert.deepStrictEqual([output.cancelledJobs.length, output.cancelledCount, output.cancelledJobs[19].name], [20, 25, 'test (19)']);
});
