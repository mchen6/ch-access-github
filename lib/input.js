'use strict';
// Input checks shared by the githubService handlers.

// 'owner/name' -> {owner, repo}, or null.
function parseRepo(value) {
  if (typeof value !== 'string') return null;
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(value);
  if (m == null || m[2] === '.' || m[2] === '..') return null;
  return {owner: m[1], repo: m[2]};
}

const isId = (v) => typeof v === 'string' && /^[1-9]\d{0,15}$/.test(v) && Number.isSafeInteger(Number(v));
const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);

// A commit's GitHub account, as GitHub's commit listing gives it -> its
// login, null when the commit has no GitHub account (author absent or null),
// or undefined when it can't be read: an author that isn't an object, or a login
// that isn't a GitHub login's shape. A login: letters, digits and dashes, not
// starting with a dash; for an Enterprise Managed User, an underscore and the
// enterprise's short code (3 to 8 letters and digits) after that; at most 39
// characters in all; and a bot's login is such a name followed by "[bot]".
// Only the login is read; the rest of the author object goes no further.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9]{3,8})?$/;
const loginShaped = (v) => {
  if (typeof v !== 'string') return false;
  const name = v.endsWith('[bot]') ? v.slice(0, -'[bot]'.length) : v;
  return name.length <= 39 && LOGIN.test(name);
};
function authorLoginOf(author) {
  if (author === undefined || author === null) return null;
  if (typeof author !== 'object' || Array.isArray(author)) return undefined;
  return loginShaped(author.login) ? author.login : undefined;
}

// a handler's own check: the module's own code through the runtime's ctx.error
// (countinghouse's logger step 1 removed the DeviceError global, and a
// catalogue code such as ARGUMENTS_INVALID is the runtime's, not a module's)
const invalid = (ctx, message) => ctx.error('INPUT_REJECTED', message);

module.exports = {parseRepo, isId, isSha, authorLoginOf, invalid};
