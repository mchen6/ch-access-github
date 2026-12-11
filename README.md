# @countinghouse/ch-access-github

countinghouse access module for GitHub: workflow runs, failed jobs, job logs and commits through GitHub's remote MCP server, read-only, with a personal access token that the runtime sends to GitHub and this module never sees.

**Status: preview.** Runs on
[countinghouse](https://github.com/mchen6/countinghouse), which calls a
remote MCP server on a module's behalf. `npm run validate` checks the
`countinghouse.remotes` declaration against the pinned runtime. An access module of the countinghouse client
packs: a `part`, loaded by a scenario and never listed to the model on its own.

## What it does

`ch-access-github/githubService` reads GitHub Actions through GitHub's MCP
server (`https://api.githubcopilot.com/mcp/`), asking it for the
`actions` and `repos` toolsets only (`X-MCP-Toolsets`: the narrowest that
holds the three tools it calls, `actions_list`, `get_job_logs` and
`list_commits`, which it also names in `X-MCP-Tools`) and for read-only
tools only (`X-MCP-Readonly: true`, which GitHub applies over any other
setting). So the token is used with the read-only tools of those two
toolsets. It also declares the three in its remote's `tools`, and
countinghouse calls no other tool on that remote with the token (this
version needs a countinghouse that reads `tools`, from commit d731c6db; an
older one refuses to load it). GitHub adds the tools `X-MCP-Tools` names to the toolsets rather
than filtering them, and its docs don't say that `X-MCP-Tools` alone keeps
the server from loading its default toolsets, so the toolsets stay set. The
headers are GitHub's, in
https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md;
the server honours them, so they narrow what the token is used for, but the
token's own permissions are the boundary,
declared as the remote `github` in the short form, `"credential":
"GITHUB_TOKEN"`: the runtime sends it as `Authorization: Bearer <token>`,
and only to `https://api.githubcopilot.com`. The token is this module's
own credential, stored with `ch-local credentials add ch-access-github`
(a token an earlier release of ch-local stored is carried over; a
development home that bound one to 0.1.0 under `COUNTINGHOUSE_GITHUB_TOKEN`
adds it again). It is held by the
runtime and never reaches this module.

The token it needs: a fine-grained personal access token, limited to the
repositories you want triaged, with the repository permissions
**Actions: Read-only** and **Contents: Read-only** (GitHub adds
**Metadata: Read-only** itself). Nothing that writes. A classic token or a
`gh` login works too, but usually carries the `repo` scope, which can
write: if the headers above were ignored, it could reach far more than this
module reads. Prefer the fine-grained token.

| Action | Input | Output |
|---|---|---|
| `listRuns` | `{repo, branch?, limit<=300}` | `{runs: [{runId, conclusion, commit, branch, createdAt, workflow, event, url, attempt?, workflowId?}]}`, with GitHub's own conclusion (null while in progress) and every workflow. `branch` is null and `workflow` is empty when GitHub gives none; `event` is null when GitHub gives none, or a name that isn't lowercase words joined by underscores, at most 64 characters. If GitHub returns a run whose fields can't be read (no id, commit, time or URL), the call answers `REMOTE_ANSWER_INVALID` rather than leave that run out. Up to 100 runs is one call to GitHub; 101 to 300 is at most one per page of 100, fewer when a page comes back short. A run that new runs push onto the next page between calls is listed once. So the list can come back a few runs short of `limit`. Each page is read when it is asked, so a run deleted between calls can shift another past a page's end and leave it out. |
| `failedJobs` | `{repo, runId, attempt?}` | `{jobs: [{jobId, name, conclusion, steps: [{name, conclusion}]}], cancelledJobs: [{jobId, name, startedAt, completedAt, steps: [{name, conclusion}]}], cancelledCount, passed: {count, names}, attempt?}`, the failed and timed-out jobs, every page of them; `cancelledJobs`, the run's cancelled jobs, apart: a person's cancel, a later push's (cancel-in-progress) and a job's `timeout-minutes` look alike to GitHub, so they are evidence, never a failure, each with when it started and ended (`null` when GitHub gives no time) and every step's conclusion (at most 20 jobs are listed; `cancelledCount` counts them all, and a job without a name or an id is left out); `passed`, how many jobs passed and each name once (the first 50, each whole: a name may also be a failed job's); and `attempt`, the latest attempt the jobs listed show (the highest `run_attempt` among them; absent when no job is listed). A list that can't be said whole (a page that ends it, or comes back short, before its `total_count`; pages that disagree; more jobs than `total_count`; a job listed twice), a failed job without an id or a name, or a job without a whole `run_attempt`, refuses the answer (`REMOTE_ANSWER_INVALID`). With `attempt`, the jobs as of that attempt, read from GitHub's listing of every attempt (each job name at the highest attempt up to it that ran it; `attempt` is then the attempt asked for): an attempt no job ran at is `ATTEMPT_NOT_FOUND`, and one its jobs can't tell (a name more than one job has, re-run in part; jobs with no name at more than one attempt) is `ATTEMPT_NOT_SAID`. The 10 pages hold every attempt's jobs together |
| `jobLog` | `{repo, jobId}` | `{text, lines, bytes, expired, expiredStatus, truncated}`. A large log may come back as its tail, its last lines only: `truncated: true` says so. A log past retention or gone (410/404) is `expired: true`, not an error; `expiredStatus` says which status GitHub gave (410 or 404), and is `null` when the log is not expired. A 404 can also mean a mistyped repository, or one the token cannot see, so `expiredStatus: 404` alone doesn't prove the log expired. Any other error the server answers is `LOG_UNAVAILABLE`, with its text in `details.serverText`; an answer that is not JSON, or has no log text, is `REMOTE_ANSWER_INVALID`. |
| `runCommits` | `{repo, commit}` | `{commit, authorLogin}`: a GitHub login, never a name or an email; `null` when the commit has no GitHub account, and a login that isn't a GitHub login's shape refuses the answer (`REMOTE_ANSWER_INVALID`) |
| `fileCommits` | `{repo, path, since, until}` | `{commits: [{sha, date, authorLogin}], more}`: the commits on the default branch that changed a path (a file, or anything under a directory) between two dates, newest first by commit date, at most five, and whether there are more; a sha, the commit date and the author's GitHub login only (`null` when the commit has no GitHub account; a login that isn't a GitHub login's shape refuses the answer), never a message, a name or an email (the listing gives a field subset only at the top level, so each entry is cut to these as it is read). `until` is required, so it is never the newest commits, and a commit dated outside the window refuses the answer |

A refusal from GitHub is `REMOTE_FAILED` (`LOG_UNAVAILABLE` for a log). Its message names the class of the status and whether trying again may help:
- 401: the token was refused;
- 403: access denied (the action needs Actions, or Contents for `runCommits` and `fileCommits`), or a rate limit;
- 429, or any other error whose text names a rate limit, except a 401 or 404, which keep their own class: a rate limit;
- 404: not found, or the token cannot see it;
- a 5xx other than 501 and 505: a failure on GitHub's side;
- 408 or 425: the request was turned away this time;
- any other status: the request was refused;
- an error with no status, or one below 400: said as such.

A 404 is `COMMIT_NOT_FOUND` for `runCommits` (the commit is not there, or the token cannot see the repository), and `expired: true` for `jobLog`. GitHub's own text is in `details.serverText`, and its status in `details.status` (`null` when there is none, or it is below 400). A rate limit (a 429, or an error whose text names one) also carries `details.rateLimited: true`: stop calling for a while, since GitHub's answer gives no time to wait. A failure on GitHub's side, a 408 or 425, or an error with no status, carries `details.transient: true`: trying again may help. Each refusal writes one line to the operator's log, with the action, the status, the class and the size of GitHub's text, never the text itself.

Every output object refuses fields it does not name. `lib/remote.js` is the
one place a tool is named, so a rename on GitHub's side is one table entry.

The tests run against responses recorded once from GitHub's server
(`test/fixtures/mcp-results`, described in its README). Tokens, emails,
names and log lines are scrubbed from them. No test calls GitHub.

Part of the countinghouse client packs. Each package has its own repository. The family's design and plan are in
[ch-packs](https://github.com/mchen6/ch-packs) (public); the end-to-end acceptance test, which installs every package and calls the
tool, runs in [ch-local](https://github.com/mchen6/ch-local)'s CI.

## Development

```
npm ci
npm test
npm run validate   # packs the module and runs countinghouse-validate on the tarball
```

Pure JavaScript, no native module. Node 22.16 or later, as countinghouse. CI
runs Node 24 on Linux, macOS and Windows, and Node 22.16, the floor, on Linux.

## Publishing

Releases are published by `.github/workflows/publish.yml` under npm
trusted publishing: a `v<version>` tag on a `main` commit whose
package.json carries that version. No npm token exists anywhere and no 2FA
code is typed for a release. One-time setup on npmjs.com, by the
maintainer: the package is first published by hand, as a placeholder: in an empty
directory, a package.json holding only name, version "0.0.1-placeholder.0"
and description "Placeholder for the first release; not for use. Install a
released version.", then `npm publish --access public --tag placeholder`
(2FA). The one-time placeholder publish uses a throwaway pre-release
version (e.g. 0.0.1-placeholder.0) under a dist-tag other than latest
(e.g. `--tag placeholder`), never the release's version; deprecate it once
the real version is out. Then check `npm dist-tag ls <package>`: if
`latest` names the placeholder, `npm install <package>` installs it until
the real version is published (publishing the real version without
`--tag` moves `latest` to it), so publish the real version before the
package's name is given to anyone. Then **Settings → Trusted publishing → GitHub
Actions** with owner `mchen6`, repository `ch-access-github`, workflow
`publish.yml`, environment `npm-release`, allowing `npm publish` as well as
`npm stage publish`;
then **Settings → Publishing access → Require two-factor authentication
and disallow tokens**. A new trusted-publisher configuration must publish
once within two days or it expires. The publish job runs in the
repository's `npm-release` environment and waits there for the
maintainer's approval before it publishes.

## License

Apache-2.0.
