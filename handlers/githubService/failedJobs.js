'use strict';
// ch-access-github/githubService.failedJobs: {repo, runId} -> {jobs, passed, attempt?}:
// the jobs that failed or timed out, with every step's name and conclusion, and
// the jobs that passed, by name, and the latest attempt the jobs listed show:
// the highest run_attempt among them (lib/jobs.js collectJobs, which refuses a
// listing it can't say whole, or the attempt of).
const {collectJobs} = require('../../lib/jobs');
const {parseRepo, isId, invalid} = require('../../lib/input');

const PER_PAGE = 100;

module.exports = async (input, ctx) => {
  const where = parseRepo(input != null ? input.repo : null);
  if (where == null) throw invalid(ctx, 'repo must be "owner/name"');
  if (!isId(input.runId)) throw invalid(ctx, 'runId must be a run id, as digits');
  return {output: await collectJobs(ctx, {...where, runId: input.runId}, PER_PAGE)};
};
