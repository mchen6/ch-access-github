'use strict';
// ch-access-github/githubService.fileCommits: {repo, path, since, until} ->
// {commits: [{sha, date}]}: the commits that changed one file between two
// dates, newest first, at most five; a commit's sha and its commit date only.
// `until` is required, so the answer is the commits before a moment (an
// error's first sight), never the newest ones. GitHub's commit listing gives
// a field subset only at the top level, so `commit` is fetched for its date;
// its message, names and emails are read by nothing here and never leave.
const {request, causeOf, refusalDetails} = require('../../lib/remote');
const {parseRepo, isSha, invalid} = require('../../lib/input');

const MAX = 5;
const YEAR_MS = 366 * 24 * 3600e3;
// (a path inside the repository: relative, no "..", no control character, at most 512 characters)
const pathOk = (p) => typeof p === 'string' && p.length > 0 && p.length <= 512 && !p.startsWith('/') && !/[\u0000-\u001f\u007f\\]/.test(p)
  && !p.split('/').some((part) => part === '..' || part === '.' || part === '');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const instant = (v) => (typeof v === 'string' && ISO.test(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);

module.exports = async (input, ctx) => {
  const where = parseRepo(input != null ? input.repo : null);
  if (where == null) throw invalid(ctx, 'repo must be "owner/name"');
  if (!pathOk(input.path)) throw invalid(ctx, 'path must be a file path inside the repository: relative, without "." or ".." parts, at most 512 characters');
  const since = instant(input.since);
  const until = instant(input.until);
  if (since == null || until == null) throw invalid(ctx, 'since and until must be UTC times, YYYY-MM-DDTHH:MM:SSZ');
  if (!(since < until) || until - since > YEAR_MS) throw invalid(ctx, 'since must be before until, and at most a year before it');
  const {error, body} = await request(ctx, 'fileCommits', {...where, path: input.path, since: input.since, until: input.until, perPage: MAX, fields: ['sha', 'commit']});
  if (error != null) throw ctx.error('REMOTE_FAILED', `GitHub's server could not list the commits of ${input.path} in ${input.repo}${causeOf(error, 'Contents')}`, refusalDetails(error));
  if (!Array.isArray(body)) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the commits of ${input.path} with something that is not a list of commits`);
  const commits = [];
  for (const c of body.slice(0, MAX)) {
    const date = c != null && c.commit != null && c.commit.committer != null ? c.commit.committer.date : null;
    if (c == null || !isSha(c.sha) || instant(date) == null) {
      throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the commits of ${input.path} with an entry that has no full sha or no commit date`);
    }
    commits.push({sha: c.sha, date});
  }
  return {output: {commits}};
};
