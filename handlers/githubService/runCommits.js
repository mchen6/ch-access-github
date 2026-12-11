'use strict';
// ch-access-github/githubService.runCommits: {repo, commit} -> {commit,
// authorLogin}: the GitHub login of the commit's author, never a name or email.
const {request, statusOf, refusal} = require('../../lib/remote');
const {parseRepo, isSha, authorLoginOf, invalid} = require('../../lib/input');

module.exports = async (input, ctx) => {
  const where = parseRepo(input != null ? input.repo : null);
  if (where == null) throw invalid(ctx, 'repo must be "owner/name"');
  if (!isSha(input.commit)) throw invalid(ctx, 'commit must be a full 40-character commit SHA');
  // Only the fields read: names, emails and the message never cross into the module.
  const {error, body} = await request(ctx, 'runCommits', {...where, sha: input.commit, perPage: 1, fields: ['sha', 'author']});
  // An unknown SHA: GitHub answers 404 Not Found, or 422 "No commit found for SHA".
  // (a 404 is also what a repository the token cannot see answers: said so)
  // (every refusal logged once; a commit not found carries the server's text
  // and its status only, never a retry hint or a rate limit: it is an answer)
  if (error != null) {
    const {cause, details} = refusal('runCommits', error, 'Contents');
    const notFound = {serverText: details.serverText, status: details.status};
    if (statusOf(error) === 404) throw ctx.error('COMMIT_NOT_FOUND', `commit ${input.commit} is not in ${input.repo}, or the token cannot see ${input.repo} (404)`, notFound);
    if (/\b422 Unprocessable Entity\b|No commit found/.test(error)) throw ctx.error('COMMIT_NOT_FOUND', `commit ${input.commit} is not in ${input.repo}`, notFound);
    throw ctx.error('REMOTE_FAILED', `GitHub's server could not read commit ${input.commit}${cause}`, details);
  }
  if (!Array.isArray(body)) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered commit ${input.commit} with something that is not a list of commits`);
  const first = body[0];
  if (first == null || first.sha !== input.commit) throw ctx.error('COMMIT_NOT_FOUND', `commit ${input.commit} is not in ${input.repo}`);
  const login = authorLoginOf(first.author);
  if (login === undefined) throw ctx.error('REMOTE_ANSWER_INVALID', `GitHub's server answered commit ${input.commit} with an author login that can't be read`);
  return {output: {commit: first.sha, authorLogin: login}};
};
