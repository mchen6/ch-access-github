'use strict';
// fileCommits: the commits that touched one path between two dates, sha, commit date and the author's GitHub login
// only, newest first, at most five (pack 2, "a possible cause": the reviewer's design review, 6 -- `until` is the
// issue's first sight, so it never lists the newest commits instead). The commit's message, names and emails are read
// by nobody and never leave.
const test = require('node:test');
const assert = require('node:assert');
const {fakeCtx, fixture, body} = require('./fake-ctx');
const fileCommits = require('../handlers/githubService/fileCommits');

const commit = (sha, date) => {
  const [c] = body('list_commits');
  return {...c, sha, commit: {...c.commit, message: 'a message with removed@example.invalid in it', committer: {name: 'Example Author', email: 'removed@example.invalid', date}}};
};
const answer = (list) => ({result: {content: [{type: 'text', text: JSON.stringify(list)}]}});
const ARGS = {repo: 'mchen6/countinghouse', path: 'lib/sessions.js', since: '2026-11-01T00:00:00Z', until: '2026-11-20T12:00:00Z'};

test('fileCommits: sha, commit date and author login only, newest first, at most five; asked between the two dates for that path', async () => {
  const list = ['a', 'b', 'c', 'd', 'e', 'f'].map((x, i) => commit(x.repeat(40), `2026-11-1${9 - i}T10:00:00Z`));
  const ctx = fakeCtx({list_commits: answer(list)});
  const {output} = await fileCommits(ARGS, ctx);
  assert.deepStrictEqual(output, {commits: list.slice(0, 5).map((c) => ({sha: c.sha, date: c.commit.committer.date, authorLogin: c.author.login})), more: true});
  assert.match(output.commits[0].authorLogin, /^[A-Za-z0-9-]+$/);
  for (const c of output.commits) assert.deepStrictEqual(Object.keys(c).sort(), ['authorLogin', 'date', 'sha']);
  const text = JSON.stringify(output);
  assert.ok(!text.includes('@') && !text.includes('Example Author') && !text.includes('message') && !text.includes('avatar') && !text.includes('profile'), text);
  assert.deepStrictEqual(ctx.calls, [{address: 'remote:github/list_commits',
    args: {owner: 'mchen6', repo: 'countinghouse', path: 'lib/sessions.js', since: ARGS.since, until: ARGS.until, perPage: 6, fields: ['sha', 'commit', 'author']}}]);
  // (none in the window: none; five or fewer: more false)
  assert.deepStrictEqual((await fileCommits(ARGS, fakeCtx({list_commits: answer([])}))).output, {commits: [], more: false});
});

// (the medium on fileCommits: newest first by commit date, whatever order the history gives; and the window checked here,
// never trusted to the server -- a server that dropped `until` would give the newest commits instead)
test('fileCommits sorts by commit date, newest first; an entry outside the window refuses the answer', async () => {
  const shuffled = [commit('a'.repeat(40), '2026-11-10T10:00:00Z'), commit('b'.repeat(40), '2026-11-15T10:00:00Z'), commit('c'.repeat(40), '2026-11-12T10:00:00Z')];
  const {output} = await fileCommits(ARGS, fakeCtx({list_commits: answer(shuffled)}));
  assert.deepStrictEqual(output.commits.map((c) => c.sha[0]), ['b', 'c', 'a']);
  for (const date of ['2026-11-25T00:00:00Z', '2026-10-01T00:00:00Z']) {
    await assert.rejects(fileCommits(ARGS, fakeCtx({list_commits: answer([commit('d'.repeat(40), date)])})),
      (err) => err.code === 'REMOTE_ANSWER_INVALID' && /outside/.test(err.message), date);
  }
});

test('fileCommits validates its input: a relative path inside the repository, two dates in order, a year at most', async () => {
  const bad = [{...ARGS, path: '/etc/passwd'}, {...ARGS, path: '../x'}, {...ARGS, path: 'a/../../x'}, {...ARGS, path: ''}, {...ARGS, path: 'x'.repeat(513)},
    {...ARGS, path: 'a\\nb'}, {...ARGS, path: 'a\nb'}, {...ARGS, path: 'a\u0001b'}, {...ARGS, path: 'a\u0085b'}, {...ARGS, path: 'a\u2028b'},
    {...ARGS, path: 'a//b'}, {...ARGS, path: 'a/'}, {...ARGS, path: './x'},
    {...ARGS, since: '2026-02-30T00:00:00Z'}, {...ARGS, until: '2026-11-20T24:00:00Z'}, {...ARGS, since: '2026-11-01'}, {...ARGS, since: 'yesterday'}, {...ARGS, until: undefined}, {...ARGS, since: ARGS.until, until: ARGS.since},
    {...ARGS, since: '2025-01-01T00:00:00Z'}, {...ARGS, repo: 'nope'}];
  for (const input of bad) {
    await assert.rejects(fileCommits(input, fakeCtx({list_commits: answer([])})), (err) => err.code === 'INPUT_REJECTED', JSON.stringify(input));
  }
});

test('an answer that is not a list of commits, or a commit with no date, is refused, never half read', async () => {
  for (const list of [{}, [{sha: 'a'.repeat(40)}], [{sha: 'short', commit: {committer: {date: '2026-11-10T00:00:00Z'}}}], [commit('a'.repeat(40), 'not a date')]]) {
    await assert.rejects(fileCommits(ARGS, fakeCtx({list_commits: answer(list)})), (err) => err.code === 'REMOTE_ANSWER_INVALID', JSON.stringify(list).slice(0, 80));
  }
});

test('a refused listing names its cause; a repository the token cannot see is said so', async () => {
  const refused = {result: {isError: true, content: [{type: 'text', text: 'failed to list commits: GET https://api.github.com/repos/mchen6/x/commits: 404 Not Found []'}]}};
  await assert.rejects(fileCommits({...ARGS, repo: 'mchen6/x'}, fakeCtx({list_commits: refused})), (err) => err.code === 'REMOTE_FAILED' && /404/.test(err.message));
  // (fixture() is the recorded answer of another call: the shape this one reads)
  assert.ok(fixture('list_commits') != null);
});

test('fileCommits: a commit with no GitHub account gives authorLogin null, its author absent or null', async () => {
  const absent = commit('a'.repeat(40), '2026-11-10T10:00:00Z');
  delete absent.author;
  const none = {...commit('b'.repeat(40), '2026-11-11T10:00:00Z'), author: null};
  const {output} = await fileCommits(ARGS, fakeCtx({list_commits: answer([absent, none])}));
  assert.deepStrictEqual(output.commits.map((c) => [c.sha[0], c.authorLogin]), [['b', null], ['a', null]]);
});

test('fileCommits keeps every GitHub login shape as GitHub gives it: a bot\'s, an Enterprise Managed User\'s, 39 characters', async () => {
  for (const login of ['example-app[bot]', 'mona-cat_octo', 'octo_admin', `${'x'.repeat(34)}_octo`, 'x'.repeat(39), 'old--name-']) {
    const c = {...commit('a'.repeat(40), '2026-11-10T10:00:00Z'), author: {login}};
    const {output} = await fileCommits(ARGS, fakeCtx({list_commits: answer([c])}));
    assert.strictEqual(output.commits[0].authorLogin, login);
  }
});

test('an author login that is not a GitHub login\'s shape refuses the answer, never half read', async () => {
  const good = commit('a'.repeat(40), '2026-11-12T10:00:00Z');
  for (const author of [{}, {login: ''}, {login: null}, {login: 42}, {login: 'a b'}, {login: 'a\nb'}, {login: 'x'.repeat(40)}, {login: '-lead'}, {login: 'a[bot'}, 'login',
    {login: 'mona_ab'}, {login: 'mona_toolong99'}, {login: `${'x'.repeat(35)}_octo`}, {login: 'mona_octo_two'}, {login: '_octo'}]) {
    const bad = {...commit('b'.repeat(40), '2026-11-11T10:00:00Z'), author};
    await assert.rejects(fileCommits(ARGS, fakeCtx({list_commits: answer([good, bad])})),
      (err) => err.code === 'REMOTE_ANSWER_INVALID' && /author login/.test(err.message), JSON.stringify(author));
  }
});
