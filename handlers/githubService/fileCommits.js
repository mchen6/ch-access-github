'use strict';
// ch-access-github/githubService.fileCommits: {repo, path, since, until} ->
// {commits: [{sha, date, authorLogin}], more}: the commits on the repository's
// default branch that changed a path (a file, or anything under a directory)
// between two dates, newest first by commit date, at most five; a commit's sha,
// commit date and its author's GitHub login only (null when the commit has no
// GitHub account), never a name or an email. `more`: whether the window holds more
// than five.
// `until` is required, so the answer is the commits before a moment (an
// error's first sight), never the newest ones -- and every commit's date is
// checked to be inside the window here, never trusted to the server.
// GitHub's commit listing gives a field subset only at the top level, so
// `commit` is fetched for its date and `author` for its login: each entry is
// cut to its sha, date and login the moment it is read, and nothing else of it
// is kept.
const {request, refusal} = require('../../lib/remote');
const {parseRepo, isSha, authorLoginOf, invalid} = require('../../lib/input');

const MAX = 5;
const YEAR_MS = 366 * 24 * 3600e3;
// (a path inside the repository: relative, no "." or ".." or empty parts, no
// control character, line separator or backslash, at most 512 characters)
const pathOk = (p) => typeof p === 'string' && p.length > 0 && p.length <= 512 && !p.startsWith('/') && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/.test(p)
  && !p.split('/').some((part) => part === '..' || part === '.' || part === '');
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?Z$/;
// (a UTC time that exists on the calendar: the parsed instant gives back the same fields, so no Feb 30 or hour 24
// rolls over)
const instant = (v) => {
  const m = typeof v === 'string' ? ISO.exec(v) : null;
  if (m == null) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  const same = d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() + 1 === Number(m[2]) && d.getUTCDate() === Number(m[3])
    && d.getUTCHours() === Number(m[4]) && d.getUTCMinutes() === Number(m[5]) && d.getUTCSeconds() === Number(m[6]);
  return same ? t : null;
};

module.exports = async (input, ctx) => {
  const where = parseRepo(input != null ? input.repo : null);
  if (where == null) throw invalid(ctx, 'repo must be "owner/name"');
  if (!pathOk(input.path)) throw invalid(ctx, 'path must be a path inside the repository: relative, without ".", ".." or empty parts, at most 512 characters');
  const since = instant(input.since);
  const until = instant(input.until);
  if (since == null || until == null) throw invalid(ctx, 'since and until must be UTC times that exist, YYYY-MM-DDTHH:MM:SSZ');
  if (!(since < until) || until - since > YEAR_MS) throw invalid(ctx, 'since must be before until, and at most a year before it');
  // (one more than the five, to say whether there are more)
  const {error, body} = await request(ctx, 'fileCommits', {...where, path: input.path, since: input.since, until: input.until, perPage: MAX + 1, fields: ['sha', 'commit', 'author']});
  if (error != null) {
    const {cause, details} = refusal('fileCommits', error, 'Contents');
    throw ctx.error('REMOTE_FAILED', `GitHub's server could not list the commits of ${input.path} in ${input.repo}${cause}`, details);
  }
  if (!Array.isArray(body)) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the commits of ${input.path} with something that is not a list of commits`);
  const commits = [];
  for (const c of body.slice(0, MAX + 1)) {
    // (cut to sha, date and login as it is read: the message, names and emails go no further)
    const sha = c != null ? c.sha : null;
    const date = c != null && c.commit != null && c.commit.committer != null ? c.commit.committer.date : null;
    const t = instant(date);
    if (!isSha(sha) || t == null) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the commits of ${input.path} with an entry that has no full sha or no commit date`);
    if (t < since || t > until) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the commits of ${input.path} with one dated outside the window asked for`);
    const authorLogin = authorLoginOf(c.author);
    if (authorLogin === undefined) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered the commits of ${input.path} with an entry whose author login can't be read`);
    commits.push({sha, date, authorLogin, t});
  }
  commits.sort((a, b) => b.t - a.t);
  return {output: {commits: commits.slice(0, MAX).map(({sha, date, authorLogin}) => ({sha, date, authorLogin})), more: commits.length > MAX}};
};
