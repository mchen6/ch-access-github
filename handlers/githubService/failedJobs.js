'use strict';
// ch-access-github/githubService.failedJobs: {repo, runId, attempt?} -> {jobs, passed, attempt?}:
// the jobs that failed or timed out, with every step's name and conclusion, and
// the jobs that passed, by name, and the latest attempt the jobs listed show:
// the highest run_attempt among them (lib/jobs.js collectJobs, which refuses a
// listing it can't say whole, or the attempt of); at an attempt, that attempt's
// jobs alone, or ATTEMPT_NOT_FOUND / ATTEMPT_NOT_SAID where the listing can't
// say them (lib/jobs.js atAttempt).
const {collectJobs} = require('../../lib/jobs');
const {parseRepo, isId, invalid} = require('../../lib/input');

const PER_PAGE = 100;

module.exports = async (input, ctx) => {
  const where = parseRepo(input != null ? input.repo : null);
  if (where == null) throw invalid(ctx, 'repo must be "owner/name"');
  if (!isId(input.runId)) throw invalid(ctx, 'runId must be a run id, as digits');
  if (input.attempt !== undefined && !(Number.isSafeInteger(input.attempt) && input.attempt >= 1)) throw invalid(ctx, 'attempt must be a whole number from 1');
  return {output: await collectJobs(ctx, {...where, runId: input.runId, attempt: input.attempt}, PER_PAGE)};
};
