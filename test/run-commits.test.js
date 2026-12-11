'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {fakeCtx, fixture, body} = require('./fake-ctx');
const runCommits = require('../handlers/githubService/runCommits');

const SHA = '5c23de037f76a066f7b40fbf9ba4c993ceed8c42';

test('runCommits strips emails and keeps logins', async () => {
  const ctx = fakeCtx({list_commits: fixture('list_commits')});
  const {output} = await runCommits({repo: 'mchen6/countinghouse', commit: SHA}, ctx);
  assert.deepStrictEqual(output, {commit: SHA, authorLogin: body('list_commits')[0].author.login});
  assert.match(output.authorLogin, /^[A-Za-z0-9-]+$/);
  const text = JSON.stringify(output);
  assert.ok(!text.includes('removed@example.invalid') && !text.includes('Example Author') && !text.includes('@'));
  // Only the two fields read: the commit's names, emails and message never cross into the module.
  assert.deepStrictEqual(ctx.calls, [{address: 'remote:github/list_commits', args: {owner: 'mchen6', repo: 'countinghouse', sha: SHA, perPage: 1, fields: ['sha', 'author']}}]);
});

test('a commit with no GitHub account gives authorLogin null', async () => {
  const [c] = body('list_commits');
  const noAccount = {result: {content: [{type: 'text', text: JSON.stringify([{...c, author: null}])}]}};
  const {output} = await runCommits({repo: 'mchen6/countinghouse', commit: SHA}, fakeCtx({list_commits: noAccount}));
  assert.deepStrictEqual(output, {commit: SHA, authorLogin: null});
});

test('the commit answered is the one asked for, or the call fails', async () => {
  const [c] = body('list_commits');
  const other = {result: {content: [{type: 'text', text: JSON.stringify([{...c, sha: 'f'.repeat(40)}])}]}};
  await assert.rejects(runCommits({repo: 'mchen6/countinghouse', commit: SHA}, fakeCtx({list_commits: other})), (err) => err.code === 'COMMIT_NOT_FOUND');
  const none = {result: {content: [{type: 'text', text: '[]'}]}};
  await assert.rejects(runCommits({repo: 'mchen6/countinghouse', commit: SHA}, fakeCtx({list_commits: none})), (err) => err.code === 'COMMIT_NOT_FOUND');
});

test('runCommits validates its input', async () => {
  const ctx = fakeCtx({});
  const invalid = (err) => err.code === 'INPUT_REJECTED';
  for (const bad of [null, {}, {repo: 'a/b'}, {repo: 'a/b', commit: 'xyz'}, {repo: 'a/b', commit: 'abc'}, {repo: 'a', commit: SHA}]) {
    await assert.rejects(runCommits(bad, ctx), invalid, JSON.stringify(bad));
  }
  assert.strictEqual(ctx.calls.length, 0);
});

// From /code-review medium on PR #32.
test('a commit the server does not know is COMMIT_NOT_FOUND, other errors REMOTE_FAILED', async () => {
  const err = (text) => ({result: {isError: true, content: [{type: 'text', text}]}});
  const run = (text) => runCommits({repo: 'mchen6/countinghouse', commit: SHA}, fakeCtx({list_commits: err(text)}));
  await assert.rejects(run(`failed to list commits: GET https://api.github.com/repos/mchen6/countinghouse/commits?sha=${SHA}: 404 Not Found []`), (e) => e.code === 'COMMIT_NOT_FOUND');
  await assert.rejects(run('failed to list commits: 422 No commit found for SHA: ' + SHA), (e) => e.code === 'COMMIT_NOT_FOUND');
  await assert.rejects(run('failed to list commits: 502 Bad Gateway'), (e) => e.code === 'REMOTE_FAILED' && /502/.test(e.details.serverText));
});

// From /code-review medium on ch-access-github#1.
test('a stray 404 or 422 in the server\'s words is not a missing commit', async () => {
  const err = (text) => ({result: {isError: true, content: [{type: 'text', text}]}});
  const run = (text) => runCommits({repo: 'mchen6/countinghouse', commit: SHA}, fakeCtx({list_commits: err(text)}));
  await assert.rejects(run('failed to list commits for acme/404: 502 Bad Gateway'), (e) => e.code === 'REMOTE_FAILED');
  await assert.rejects(run('rate limit: 422 requests left, 503 Service Unavailable'), (e) => e.code === 'REMOTE_FAILED');
});

test('an answer that is not a list of commits is REMOTE_ANSWER_INVALID', async () => {
  const wrapped = {result: {content: [{type: 'text', text: JSON.stringify({items: body('list_commits')})}]}};
  await assert.rejects(runCommits({repo: 'mchen6/countinghouse', commit: SHA}, fakeCtx({list_commits: wrapped})), (e) => e.code === 'REMOTE_ANSWER_INVALID');
});

// (the final pass on the packs, A12) The message names the cause: a 404 may
// be a repository the token cannot see, a 403 the Contents permission.
test('a commit refusal names its cause, with the permission commits need', async () => {
  const err = (text) => ({result: {isError: true, content: [{type: 'text', text}]}});
  const run = (text) => runCommits({repo: 'o/r', commit: SHA}, fakeCtx({list_commits: err(text)}));
  await assert.rejects(run(`failed to list commits: GET https://github.invalid/repos/o/r/commits?sha=${SHA}: 404 Not Found []`), (e) => e.code === 'COMMIT_NOT_FOUND' && /or the token cannot see o\/r \(404\)$/.test(e.message));
  await assert.rejects(run('failed to list commits: 403 Forbidden []'), (e) => e.code === 'REMOTE_FAILED' && /the token may not read Contents there/.test(e.message));
});

test('a commit\'s 404 without its reason phrase is still COMMIT_NOT_FOUND', async () => {
  const err = (text) => ({result: {isError: true, content: [{type: 'text', text}]}});
  await assert.rejects(runCommits({repo: 'o/r', commit: SHA}, fakeCtx({list_commits: err('failed to list commits: unexpected status code: 404')})), (e) => e.code === 'COMMIT_NOT_FOUND');
});

test('runCommits refuses an author login that is not a GitHub login\'s shape; no account is still null', async () => {
  const [c] = body('list_commits');
  const one = (author) => {
    const entry = {...c};
    if (author === undefined) delete entry.author; else entry.author = author;
    return fakeCtx({list_commits: {result: {content: [{type: 'text', text: JSON.stringify([entry])}]}}});
  };
  for (const author of [{}, {login: ''}, {login: null}, {login: 42}, {login: 'a b'}, {login: 'a\nb'}, {login: 'x'.repeat(40)}, {login: '-lead'}, {login: 'a[bot'}, 'login',
    {login: 'mona_ab'}, {login: 'mona_toolong99'}, {login: `${'x'.repeat(35)}_octo`}, {login: 'mona_octo_two'}, {login: '_octo'}]) {
    await assert.rejects(runCommits({repo: 'mchen6/countinghouse', commit: SHA}, one(author)),
      (err) => err.code === 'REMOTE_ANSWER_INVALID' && /author login/.test(err.message), JSON.stringify(author));
  }
  assert.deepStrictEqual((await runCommits({repo: 'mchen6/countinghouse', commit: SHA}, one(undefined))).output, {commit: SHA, authorLogin: null});
  for (const login of ['example-app[bot]', 'mona-cat_octo', 'octo_admin', `${'x'.repeat(34)}_octo`, 'x'.repeat(39), 'old--name-']) {
    assert.deepStrictEqual((await runCommits({repo: 'mchen6/countinghouse', commit: SHA}, one({...c.author, login}))).output, {commit: SHA, authorLogin: login});
  }
});
