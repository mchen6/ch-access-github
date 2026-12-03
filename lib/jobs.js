'use strict';
// A run's failed jobs, every page of them, its cancelled jobs apart (the
// evidence of a cancel, never a failure), the jobs that passed (how many, and
// by name), and the latest attempt its jobs show.
const {request, refusal} = require('./remote');

const FAILED = new Set(['failure', 'timed_out']);
const MAX_PAGES = 10; // 1,000 jobs at 100 a page; GitHub's matrix limit is 256

// The failed jobs of a run, and the latest attempt the jobs listed show: the
// highest run_attempt among them, failed or not (after "Re-run failed jobs"
// the listing may hold jobs that were not re-run, at the attempt before),
// else none (no job listed). -> {jobs, cancelledJobs, cancelledCount, passed,
// attempt?}. Fails closed, refusing the
// answer (REMOTE_ANSWER_INVALID): a list that can't be said whole -- a page
// that ends it, or comes back short, before its total_count; pages that
// disagree on total_count; more jobs than total_count; a job listed twice (a
// re-run began between pages) -- and, for the attempt, an entry without a
// whole run_attempt (the highest of the rest could be a lower bound passed
// off as the latest). It relies on total_count being the number of jobs the
// listing serves, every page but the last a full one, as GitHub's are. A
// limit: a re-run that shifts the pages without changing total_count or
// repeating a job is not seen. withAttempt false: the
// jobs only, no run_attempt read.
// At an `attempt`: GitHub's listing filtered "all" (every attempt's jobs, each
// with its run_attempt; every page of it, each page a call, within the same
// MAX_PAGES, under the same rules), seen as GitHub would have listed that
// attempt as its latest (atAttempt). The attempt said is the highest the kept
// jobs show: one no job ran at says another, so it is never taken for a
// record of that one.
async function collectJobs(ctx, {owner, repo, runId, attempt}, perPage, {withAttempt = true} = {}) {
  const all = [];
  const filter = attempt != null ? {workflow_jobs_filter: {filter: 'all'}} : {};
  let total = null;
  const notWhole = (why) => ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId} with pages that do not make one list: ${why}`);
  for (let page = 1; page <= MAX_PAGES; page++) {
    const {error, body} = await request(ctx, 'failedJobs', {owner, repo, resource_id: runId, ...filter, perPage, page});
    if (error != null) {
      const {cause, details} = refusal('failedJobs', error);
      throw ctx.error('REMOTE_FAILED', `GitHub's server could not list the jobs of run ${runId}${cause}`, details);
    }
    // The server nests the list: {jobs: {total_count, jobs: [...]}}.
    const list = body != null && body.jobs != null && Array.isArray(body.jobs.jobs) ? body.jobs.jobs : null;
    if (list == null || !Number.isInteger(body.jobs.total_count)) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId} without a jobs list and its total_count`);
    if (total !== null && body.jobs.total_count !== total) throw notWhole('their total_count changed');
    total = body.jobs.total_count;
    // (more than the pages can hold: known at once)
    if (total > MAX_PAGES * perPage) break;
    all.push(...list);
    if (all.length > total) throw notWhole('more jobs than their total_count');
    if (all.length === total) {
      const ids = all.filter((j) => j != null && typeof j === 'object' && j.id != null).map((j) => String(j.id));
      if (new Set(ids).size !== ids.length) throw notWhole('a job listed twice');
      const kept = attempt != null ? atAttempt(ctx, runId, all, attempt) : all;
      const jobs = failedOf(ctx, runId, kept);
      return withAttempt ? {jobs, ...cancelledOf(kept), passed: passedOf(kept), ...attemptOf(ctx, runId, kept)} : {jobs};
    }
    // (a page short of a full one, or empty, before the total is reached)
    if (list.length < perPage) throw notWhole('a page ended before their total_count');
  }
  // (at an attempt the pages hold every attempt's jobs together)
  throw ctx.error('JOBS_INCOMPLETE', attempt != null ? `run ${runId}'s attempts together have more jobs than ${MAX_PAGES} pages of ${perPage} hold`
    : `run ${runId} has more jobs than ${MAX_PAGES} pages of ${perPage} hold`);
}

// The jobs that passed, by name, as the listing gives them (each job's latest
// attempt: after "Re-run failed jobs" a job not re-run shows its earlier
// pass, and it passed in this run): conclusion success only. count is how
// many jobs passed (two of one name -- same-named jobs of two called
// workflows -- are two); names lists each name once, in the order listed,
// the first MAX_PASSED. A name may be both a passed and a failed job's: two
// jobs of that name, one of each. A job with no name is counted, not named
// (an entry that is no job refuses the whole listing: attemptOf). A name is
// whole, as a failed job's is: the pack redacts it before anything cuts it
// (a token cut first is one redaction no longer knows).
const MAX_PASSED = 50;
function passedOf(all) {
  const passed = all.filter((j) => j != null && typeof j === 'object' && j.conclusion === 'success');
  const names = [...new Set(passed.filter((j) => typeof j.name === 'string' && j.name !== '').map((j) => j.name))].slice(0, MAX_PASSED);
  return {count: passed.length, names};
}

// A run's jobs as of an attempt: for each job name, the jobs at the highest
// attempt up to it that ran it ("Re-run failed jobs" re-runs some; the others
// keep their earlier attempt, and count at this one). A job with no whole
// run_attempt makes the listing invalid: it is never read as some attempt's.
// Fails closed where the attempt can't be told from the jobs: an attempt no
// job ran at (ATTEMPT_NOT_FOUND: never answered with another attempt's jobs);
// a name more than one job has, whose latest attempt up to it ran another
// number of them than an attempt before (re-run in part: which of them it
// re-ran isn't known), or jobs with no name at more than one attempt (one
// can't be matched across attempts at all): ATTEMPT_NOT_SAID, never one
// dropped. A name is the only match GitHub's listing gives across attempts.
function atAttempt(ctx, runId, all, attempt) {
  // (an entry that is no job refuses the listing, as attemptOf refuses it without an attempt)
  if (all.some((j) => j == null || typeof j !== 'object' || Array.isArray(j))) {
    throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId}'s attempts with an entry that is no job`);
  }
  const listedJobs = all;
  if (listedJobs.some((j) => !(Number.isSafeInteger(j.run_attempt) && j.run_attempt >= 1))) {
    throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId}'s attempts with a job that has no attempt number`);
  }
  // (every attempt's, or nothing: a server that dropped the filter answers each
  // job's latest attempt only, which would read as an earlier attempt's record.
  // Where any job is above attempt 1, some name shows at two attempts -- the
  // job re-run, and the run it was re-run from -- or the listing is refused)
  if (listedJobs.some((j) => j.run_attempt >= 2)) {
    const seenAt = new Map();
    for (const j of listedJobs) if (typeof j.name === 'string' && j.name !== '') { if (!seenAt.has(j.name)) seenAt.set(j.name, new Set()); seenAt.get(j.name).add(j.run_attempt); }
    if (![...seenAt.values()].some((at) => at.size >= 2)) {
      throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId}'s attempts with each job at one attempt only: not every attempt's`);
    }
  }
  const jobs = listedJobs.filter((j) => j.run_attempt <= attempt);
  if (!jobs.some((j) => j.run_attempt === attempt)) throw ctx.error('ATTEMPT_NOT_FOUND', `run ${runId} shows no job at attempt ${attempt}`);
  const notSaid = (why) => ctx.error('ATTEMPT_NOT_SAID', `run ${runId}'s attempt ${attempt} can't be told from its jobs: ${why}`);
  const nameOf = (j) => (typeof j.name === 'string' && j.name !== '' ? j.name : null);
  if (new Set(jobs.filter((j) => nameOf(j) == null).map((j) => j.run_attempt)).size > 1) throw notSaid('jobs with no name ran at more than one attempt');
  // name -> Map(attempt -> how many jobs of that name ran at it)
  const counts = new Map();
  for (const j of jobs) {
    const n = nameOf(j);
    if (n == null) continue;
    if (!counts.has(n)) counts.set(n, new Map());
    const c = counts.get(n);
    c.set(j.run_attempt, (c.get(j.run_attempt) || 0) + 1);
  }
  const latest = new Map();
  for (const [n, c] of counts) {
    const at = Math.max(...c.keys());
    const most = Math.max(...c.values());
    if (most !== c.get(at)) throw notSaid(`${most} jobs share one name, and attempt ${at} ran ${c.get(at)} of them`);
    latest.set(n, at);
  }
  return jobs.filter((j) => nameOf(j) == null || latest.get(nameOf(j)) === j.run_attempt);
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
  // (a failed job's id names its log: one without an id is no job to read)
  if (failed.some((j) => !(Number.isSafeInteger(j.id) && j.id > 0) && !(typeof j.id === 'string' && /^[1-9]\d*$/.test(j.id)))) {
    throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the jobs of run ${runId} with a failed job that has no id`);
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
      steps: stepsOf(j)
    }));
}
const stepsOf = (j) => (Array.isArray(j.steps) ? j.steps : []).map((s) => (s != null && typeof s === 'object'
  ? {name: typeof s.name === 'string' ? s.name : '', conclusion: typeof s.conclusion === 'string' ? s.conclusion : null}
  : {name: '', conclusion: null}));

// A run's cancelled jobs (collectJobs' cancelledJobs): GitHub ends a job
// cancelled when a person cancels the run, when a later push cancels it
// (cancel-in-progress), and when the job reaches its timeout-minutes -- the
// three alike, its log ending "The operation was canceled." So they are the
// evidence, never a failure: each with when it started and ended (GitHub's
// UTC time as given, one that parses; anything else null) and every step's
// conclusion. Evidence only, so one without a name or an id (no log to name
// it by) is left out, never the answer refused; cancelledCount counts them
// all, and the first MAX_CANCELLED are listed (cancel-in-progress cancels a
// whole matrix).
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const timeOf = (t) => (typeof t === 'string' && ISO_TIME.test(t) && Number.isFinite(Date.parse(t)) && new Date(t).toISOString().slice(0, 19) === t.slice(0, 19) ? t : null);
const MAX_CANCELLED = 20;
function cancelledOf(all) {
  const cancelled = all.filter((j) => j != null && j.conclusion === 'cancelled');
  const listed = cancelled.filter((j) => typeof j.name === 'string' && j.name !== ''
    && ((Number.isSafeInteger(j.id) && j.id > 0) || (typeof j.id === 'string' && /^[1-9]\d*$/.test(j.id))));
  return {
    cancelledJobs: listed.slice(0, MAX_CANCELLED).map((j) => ({
      jobId: String(j.id),
      name: j.name,
      startedAt: timeOf(j.started_at),
      completedAt: timeOf(j.completed_at),
      steps: stepsOf(j)
    })),
    cancelledCount: cancelled.length
  };
}

module.exports = {collectFailedJobs, collectJobs};
