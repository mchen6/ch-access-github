'use strict';
// ch-access-github/githubService.listRuns: {repo, branch?, limit} -> {runs}.
// Up to 300 runs, in pages of 100: at most three calls (PAGE_RUNS, MAX_LIMIT).
const {request, refusal} = require('../../lib/remote');
const {parseRepo, isId, invalid} = require('../../lib/input');

const text = (v) => typeof v === 'string' && v !== '';
const whole = (v) => Number.isSafeInteger(v) && v >= 1;
// (GitHub's event names are lowercase words joined by underscores; anything
// else is no event the pack could trust, so it is null and the pack leaves the
// run out of its window)
const eventName = (v) => (typeof v === 'string' && v.length <= 64 && /^[a-z](_?[a-z])*$/.test(v) ? v : null);
// What a run can't be listed without: an answer missing one is refused whole,
// never a partial list. (What GitHub may leave out -- a run's branch, name or
// workflow id -- loses nothing.)
const NEEDED = {id: (v) => whole(v) || isId(v), head_sha: text, created_at: text, html_url: text};
const lacking = (r) => Object.keys(NEEDED).find((k) => r == null || !NEEDED[k](r[k]));
const PAGE_RUNS = 100;
const MAX_LIMIT = 300;

module.exports = async (input, ctx) => {
  const where = parseRepo(input != null ? input.repo : null);
  if (where == null) throw invalid(ctx, 'repo must be "owner/name"');
  const {branch, limit} = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid(ctx, `limit must be an integer from 1 to ${MAX_LIMIT}`);
  if (branch !== undefined && (typeof branch !== 'string' || branch === '')) throw invalid(ctx, 'branch, when given, must be a branch name');
  // Pages of up to 100, newest first. The first is asked as a single listing
  // always was (no page argument); each next one names its page. A short page
  // ends the listing. New runs started between two calls push older ones down,
  // so a run already listed is listed once (by id); a page that fails refuses
  // the whole listing, never a part of it.
  const perPage = Math.min(limit, PAGE_RUNS);
  const listed = [];
  const seen = new Set();
  for (let page = 1; listed.length < limit && page <= Math.ceil(limit / PAGE_RUNS); page++) {
    const {error, body} = await request(ctx, 'listRuns', {...where, perPage, ...(page > 1 ? {page} : {}), ...(branch !== undefined ? {workflow_runs_filter: {branch}} : {})});
    if (error != null) {
      const {cause, details} = refusal('listRuns', error);
      throw ctx.error('REMOTE_FAILED', `GitHub's server could not list the runs of ${input.repo}${cause}`, details);
    }
    if (body == null || !Array.isArray(body.workflow_runs)) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the runs of ${input.repo} without a runs list`);
    // (a run an EARLIER page listed is skipped; within one page, the page
    // is taken as GitHub sent it, as a single listing always was. A run with
    // no usable id has no key: it reaches the check below, never skipped)
    const page_ = body.workflow_runs.slice(0, perPage);
    for (const r of page_) {
      const key = r != null && NEEDED.id(r.id) ? String(r.id) : null;
      if (key != null && seen.has(key)) continue;
      if (listed.length < limit) listed.push(r);
    }
    for (const r of page_) if (r != null && NEEDED.id(r.id)) seen.add(String(r.id));
    if (body.workflow_runs.length < perPage) break;
  }
  for (const r of listed) {
    const field = lacking(r);
    if (field !== undefined) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the runs of ${input.repo} with a run that has no usable ${field}`);
  }
  // Only these fields leave, attempt (a re-run keeps its run id) and workflowId
  // only when GitHub's is a whole number from 1: head_commit (names and emails)
  // never does. GitHub's server drops a null branch and sends a null name as "":
  // whichever way one is missing, branch is null and workflow is "".
  const runs = listed.map((r) => ({
    runId: String(r.id),
    conclusion: r.conclusion != null ? r.conclusion : null, // null while the run is in progress
    commit: r.head_sha,
    branch: text(r.head_branch) ? r.head_branch : null,
    createdAt: r.created_at,
    workflow: text(r.name) ? r.name : '',
    event: eventName(r.event),
    url: r.html_url,
    ...(whole(r.run_attempt) ? {attempt: r.run_attempt} : {}),
    ...(whole(r.workflow_id) ? {workflowId: String(r.workflow_id)} : {})
  }));
  return {output: {runs}};
};
