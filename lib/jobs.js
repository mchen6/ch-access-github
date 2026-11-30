'use strict';
// A run's failed jobs, every page of them, the jobs that passed, by name, and the latest attempt its jobs show.
const {request, causeOf, refusalDetails} = require('./remote');

const FAILED = new Set(['failure', 'timed_out']);
const MAX_PAGES = 10; // 1,000 jobs at 100 a page; GitHub's matrix limit is 256

// The failed jobs of a run, and the latest attempt the jobs listed show: the
// highest run_attempt among them, failed or not (after "Re-run failed jobs"
// the listing may hold jobs that were not re-run, at the attempt before),
// else none. -> {jobs, passed, attempt?}. Fails closed: an entry without a whole
// run_attempt refuses the answer (the highest of the rest could be a lower
// bound passed off as the latest); a list that can't be said whole -- a page
// that ends it before its total_count, pages that disagree on total_count, a
// job listed twice (a re-run began between pages) -- leaves attempt out, so
// a caller compares nothing by it, and passed out too (a short or doubled
// list could miscount what passed: not known). withAttempt false: the jobs only, no
// run_attempt read.
// At an `attempt`: GitHub's listing filtered "all" (every attempt's jobs, each
// with its run_attempt; every page of it, each page a call, within the same
// MAX_PAGES), seen as GitHub would have listed that attempt as its latest
// (atAttempt), under the same rules. The attempt said is the highest the kept
// jobs show: one no job ran at says another, so it is never taken for a
// record of that one.
async function collectJobs(ctx, {owner, repo, runId, attempt}, perPage, {withAttempt = true} = {}) {
  const all = [];
  const filter = attempt != null ? {workflow_jobs_filter: {filter: 'all'}} : {};
  let total = null;
  let whole = true;
  const answer = () => {
    const ids = all.filter((j) => j != null && typeof j === 'object').map((j) => String(j.id));
    if (new Set(ids).size !== ids.length) whole = false;
    const kept = attempt != null ? atAttempt(ctx, runId, all, attempt) : all;
    const jobs = failedOf(ctx, runId, kept);
    if (!withAttempt) return {jobs};
    const said = attemptOf(ctx, runId, kept);
    return whole ? {jobs, passed: passedOf(kept), ...said} : {jobs};
  };
  for (let page = 1; page <= MAX_PAGES; page++) {
    const {error, body} = await request(ctx, 'failedJobs', {owner, repo, resource_id: runId, ...filter, perPage, page});
    if (error != null) throw ctx.error('REMOTE_FAILED', `GitHub's server could not list the jobs of run ${runId}${causeOf(error)}`, refusalDetails(error));
    // The server nests the list: {jobs: {total_count, jobs: [...]}}.
    const list = body != null && body.jobs != null && Array.isArray(body.jobs.jobs) ? body.jobs.jobs : null;
    if (list == null || !Number.isInteger(body.jobs.total_count)) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId} without a jobs list and its total_count`);
    // (each page's total_count goes on deciding the walk, as it always did;
    // one that changed makes the list not whole)
    if (total !== null && body.jobs.total_count !== total) whole = false;
    total = body.jobs.total_count;
    // (more than the pages can hold: known at once)
    if (total > MAX_PAGES * perPage) break;
    if (list.length === 0) {
      if (all.length < total) whole = false;
      return answer();
    }
    all.push(...list);
    if (!(all.length < total)) return answer();
  }
  throw ctx.error('JOBS_INCOMPLETE', `run ${runId} has more jobs than ${MAX_PAGES} pages of ${perPage} hold`);
}

// The jobs that passed, by name, as the listing gives them (each job's latest
// attempt: after "Re-run failed jobs" a job not re-run shows its earlier
// pass, and it passed in this run): conclusion success only, a name once, in
// the order listed, the first MAX_PASSED named and all counted. An entry that
// is no job, or has no name, says nothing. A name is whole, as a failed job's
// is: the pack redacts it before anything cuts it (a token cut first is one
// redaction no longer knows), with the failed jobs' names.
const MAX_PASSED = 50;
function passedOf(all) {
  const seen = new Set();
  for (const j of all) if (j != null && typeof j === 'object' && j.conclusion === 'success' && typeof j.name === 'string' && j.name !== '') seen.add(j.name);
  const names = [...seen].slice(0, MAX_PASSED);
  return {count: seen.size, names};
}

// A run's jobs as of an attempt: for each job name, the jobs at the highest
// attempt up to it that ran it ("Re-run failed jobs" re-runs some; the others
// keep their earlier attempt, and count at this one). A job with no whole
// run_attempt makes the listing invalid: it is never read as some attempt's.
function atAttempt(ctx, runId, all, attempt) {
  const latest = new Map();
  const listedJobs = all.filter((j) => j != null && typeof j === 'object');
  if (listedJobs.some((j) => !(Number.isSafeInteger(j.run_attempt) && j.run_attempt >= 1))) {
    throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId}'s attempts with a job that has no attempt number`);
  }
  const jobs = listedJobs.filter((j) => j.run_attempt <= attempt);
  for (const j of jobs) if (!(latest.get(j.name) >= j.run_attempt)) latest.set(j.name, j.run_attempt);
  return jobs.filter((j) => latest.get(j.name) === j.run_attempt);
}

function attemptOf(ctx, runId, all) {
  const whole = (j) => j != null && typeof j === 'object' && Number.isSafeInteger(j.run_attempt) && j.run_attempt >= 1;
  if (!all.every(whole)) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId} with a job without a whole run_attempt`);
  return all.length === 0 ? {} : {attempt: Math.max(...all.map((j) => j.run_attempt))};
}

// The failed jobs of a run (collectJobs' jobs).
async function collectFailedJobs(ctx, where, perPage) {
  return (await collectJobs(ctx, where, perPage, {withAttempt: false})).jobs;
}

// A failed job is compared with the job of the same name in other runs, so
// one without a name refuses the answer: two that lost their names must never
// read as one job.
function failedOf(ctx, runId, all) {
  const failed = all.filter((j) => j != null && FAILED.has(j.conclusion));
  if (failed.some((j) => typeof j.name !== 'string' || j.name === '')) {
    throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId} with a failed job that has no name`);
  }
  return failed
    .map((j) => ({
      jobId: String(j.id),
      name: j.name,
      conclusion: j.conclusion,
      // (a step with no conclusion -- one that never started, whose null
      // the server may leave out -- or one that is no string is conclusion
      // null; a step's name left out is '', and a step that is no object is
      // a step with neither, so every step keeps its place for matching by
      // position)
      steps: (Array.isArray(j.steps) ? j.steps : []).map((s) => (s != null && typeof s === 'object'
        ? {name: typeof s.name === 'string' ? s.name : '', conclusion: typeof s.conclusion === 'string' ? s.conclusion : null}
        : {name: '', conclusion: null}))
    }));
}

module.exports = {collectFailedJobs, collectJobs};
