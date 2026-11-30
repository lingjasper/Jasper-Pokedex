/*
 * sync.js — GitHub persistence for collection progress.
 *
 * Contract (unchanged from earlier releases):
 *   - the token lives only in this browser's localStorage
 *   - saves go to the token owner's data repository, <login>/pokedex-save,
 *     which holds no site code (see resolveRepo). A repository typed into
 *     Save Data wins; a fork or the page's repository is the fallback for
 *     people who synced before data repositories existed.
 *   - a data repository carries a root marker file, pokedex-save.json, so a
 *     repository that only shares the name is never written to
 *   - each game saves to its own file, saves/<game>.json, on the default branch
 *   - payload: { version: 1, gameId, updatedAt, pokemon: { <entry id>: boolean } }
 *   - commit message: "Update <game id> Pokedex progress"
 *   - the blob SHA that was loaded is sent with every write, so a stale copy
 *     is rejected by GitHub (409) instead of overwriting newer progress
 *
 * This module owns authentication, load, save and sync status. It never
 * touches the DOM; the app passes callbacks for state and status.
 */
import { migrateState, safeStorage } from './core.js';

const TOKEN_KEY = 'jasper_pokedex_github_token';
const REPO_KEY = 'jasper_pokedex_github_repo';   // repository resolved for the stored token
const SHA_PREFIX = 'jasper_pokedex_save_sha_';
const LAST_SYNC_PREFIX = 'jasper_pokedex_last_synced_at_';
const LEGACY_GAME = 'pokemon-white-2';   // its first save lived in /save.json
const LEGACY_PATH = 'save.json';
const DEFAULT_REPO = { owner: 'lingjasper', name: 'Jasper-Pokedex', branch: 'main' };

export const DATA_REPO_NAME = 'pokedex-save';
export const MARKER_PATH = 'pokedex-save.json';
const MARKER_APP = 'jasper-pokedex';
const CHOSEN_KEY = 'jasper_pokedex_save_repo';   // "owner/name" typed into Save Data
// Files a freshly created repository may already contain.
const STARTER_FILE = /^(readme(\.\w+)?|licen[sc]e(\.\w+)?|\.gitignore|\.gitattributes|saves)$/i;

/** Link that opens GitHub's "new repository" form with the name filled in. */
export const NEW_REPO_URL = `https://github.com/new?name=${DATA_REPO_NAME}&visibility=private&description=${encodeURIComponent("My Pokédex save data for Jasper's Pokédex")}`;

/** "owner/name" or a github.com URL -> { owner, name }, or null. */
export function parseRepoName(value) {
  const match = String(value || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '')
    .match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
  return match ? { owner: match[1], name: match[2] } : null;
}

/**
 * The repository the page itself points at, before any token is known: on
 * GitHub Pages (<owner>.github.io/<repo>/) the repository that serves the
 * page, anywhere else the original project. It is only a starting guess;
 * once a token is stored, resolveRepo picks a repository that token can write.
 */
export function detectRepo(location = globalThis.location) {
  const host = String(location?.hostname || '');
  const owner = host.endsWith('.github.io') ? host.slice(0, -'.github.io'.length) : '';
  const name = String(location?.pathname || '').split('/').filter(Boolean)[0] || '';
  if (owner && name && !name.includes('.')) return { owner, name, branch: DEFAULT_REPO.branch };
  return { ...DEFAULT_REPO };
}

const toBase64 = text => {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};
const fromBase64 = value => {
  const binary = atob(String(value).replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
};

/**
 * host = {
 *   savePath(game)            -> "saves/<game>.json"
 *   entries(game)             -> Promise<entries> (for migrating old key shapes)
 *   getState(game)            -> current local state object
 *   applyRemote(game, state)  -> store + show a state loaded from GitHub
 *   onStatus(status)          -> { state, label, message, lastSynced }
 * }
 */
const sameRepo = (a, b) => a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();
// A short fingerprint (FNV-1a) ties a remembered repository to the token it
// was resolved for, so another tab switching tokens invalidates it.
const fingerprint = text => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
};
const parseRepo = (value, token) => {
  try {
    const repo = JSON.parse(value || 'null');
    if (!repo || !repo.owner || !repo.name || !repo.branch || repo.token !== fingerprint(token)) return null;
    return { owner: repo.owner, name: repo.name, branch: repo.branch, kind: repo.kind === 'data' ? 'data' : 'site', marker: repo.marker === true, empty: repo.empty === true };
  } catch { return null; }
};

export function createSync(host, { storage = safeStorage(globalThis.localStorage), fetchImpl = (...args) => fetch(...args), location } = {}) {
  const pageRepo = detectRepo(location);
  const token = () => storage.get(TOKEN_KEY) || '';
  const storedRepo = () => (token() ? parseRepo(storage.get(REPO_KEY), token()) : null);
  let repo = storedRepo() || { ...pageRepo, kind: 'site' };
  const chosenRepo = () => parseRepoName(storage.get(CHOSEN_KEY));
  let resolving = null;
  const API = 'https://api.github.com';
  const repoApi = () => `${API}/repos/${repo.owner}/${repo.name}`;
  const busy = new Set();
  const queued = new Set();
  let activeGame = null;

  // Blob SHAs only mean something inside one repository, so they are scoped
  // to it: switching repositories must never replay another repository's SHA.
  const shaKey = game => `${SHA_PREFIX}${game}@${repo.owner}/${repo.name}`.toLowerCase();
  const lastKey = game => `${LAST_SYNC_PREFIX}${game}@${repo.owner}/${repo.name}`.toLowerCase();
  const contentsUrl = game => `${repoApi()}/contents/${encodeURI(host.savePath(game))}`;

  const LABELS = { none: 'Enter Token', ok: 'Synced', busy: 'Syncing…', error: 'Sync Error' };
  const report = (game, state, message) => {
    if (game !== activeGame) return;
    host.onStatus({ state, label: LABELS[state], message, lastSynced: storage.get(lastKey(game)) });
  };

  const request = async (url, options = {}) => {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      ...(options.headers || {})
    };
    const used = token();
    if (used) headers.Authorization = `Bearer ${used}`;
    // no-store: GitHub lets browsers reuse a contents response for 60 s, and a
    // reused response carries an outdated SHA.
    const response = await fetchImpl(url, { ...options, headers, cache: 'no-store' });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.message || `GitHub API error ${response.status}`);
      error.status = response.status;
      error.token = used;
      throw error;
    }
    return body;
  };

  const readSave = async url => {
    const file = await request(url);
    const payload = JSON.parse(fromBase64(file.content));
    return { state: payload.pokemon || {}, sha: file.sha, updatedAt: payload.updatedAt || null };
  };
  const ref = () => `?ref=${encodeURIComponent(repo.branch)}`;
  const getRemote = game => readSave(`${contentsUrl(game)}${ref()}`);
  const getLegacy = () => readSave(`${repoApi()}/contents/${LEGACY_PATH}${ref()}`);

  const forgetRepo = () => { storage.remove(REPO_KEY); repo = { ...pageRepo, kind: 'site' }; resolving = null; };
  const remember = (found, forToken) => {
    const { owner, name, branch, kind, marker, empty } = found;
    if (token() === forToken) storage.set(REPO_KEY, JSON.stringify({ owner, name, branch, kind, marker: marker === true, empty: empty === true, token: fingerprint(forToken) }));
  };

  /**
   * What a would-be data repository holds:
   *   'ok'      our marker file is there
   *   'empty'   no commits yet
   *   'new'     only starter files (README, licence, a saves folder)
   *   'foreign' something else: not ours to write into uninvited
   */
  async function inspect(candidate) {
    const base = `${API}/repos/${candidate.owner}/${candidate.name}/contents`;
    try {
      const file = await request(`${base}/${MARKER_PATH}`);
      let marker = null;
      try { marker = JSON.parse(fromBase64(file.content)); } catch { /* not JSON */ }
      return marker?.app === MARKER_APP ? 'ok' : 'foreign';
    } catch (error) { if (error.status !== 404) throw error; }
    try {
      const listing = await request(`${base}/`);
      return Array.isArray(listing) && listing.every(item => STARTER_FILE.test(item.name)) ? 'new' : 'foreign';
    } catch (error) {
      if (error.status === 404) return 'empty';
      throw error;
    }
  }

  /** First save into a data repository: write the marker file. */
  async function ensureMarker(forToken) {
    if (repo.kind !== 'data' || repo.marker) return;
    const body = {
      message: 'Set up Pokédex save repository',
      content: toBase64(`${JSON.stringify({ app: MARKER_APP, version: 1, createdAt: new Date().toISOString() }, null, 2)}\n`)
    };
    // A repository without commits has no branch to name yet.
    if (!repo.empty) body.branch = repo.branch;
    try {
      await request(`${repoApi()}/contents/${MARKER_PATH}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (error) {
      if (error.status !== 422) throw error;   // 422: another device wrote it first
    }
    repo.marker = true;
    repo.empty = false;
    remember(repo, forToken);
  }

  /**
   * Pick the repository this token saves to, in this order:
   *   1. the repository typed into Save Data, if any (no fallback: a typo
   *      must not send saves somewhere unexpected)
   *   2. <login>/pokedex-save, the token owner's data repository
   *   3. the token owner's copy of the site (a fork), then the repository
   *      the page points at: how syncing worked before data repositories
   * A repository only qualifies when the token can push to it.
   */
  async function resolveRepo(forToken) {
    const user = await request(`${API}/user`);
    const login = String(user.login || '');
    const chosen = chosenRepo();
    const refuse = message => { const error = new Error(message); error.status = 'no-repo'; return error; };
    const candidates = [];
    // Off GitHub Pages the page repository is the original project; on a
    // fork's page it is that fork, so a fork never silently writes upstream.
    const wanted = chosen
      ? [{ ...chosen, kind: 'data', chosen: true }]
      : [{ owner: login, name: DATA_REPO_NAME, kind: 'data' }, { owner: login, name: pageRepo.name, kind: 'site' }, { ...pageRepo, kind: 'site' }];
    for (const candidate of wanted) {
      if (candidate.owner && !candidates.some(seen => sameRepo(seen, candidate))) candidates.push(candidate);
    }
    for (const candidate of candidates) {
      let info;
      try { info = await request(`${API}/repos/${candidate.owner}/${candidate.name}`); }
      catch (error) { if (error.status === 404 || error.status === 403) continue; throw error; }
      if (info.permissions && !info.permissions.push) continue;
      const found = {
        owner: info.owner?.login || candidate.owner,
        name: info.name || candidate.name,
        branch: info.default_branch || DEFAULT_REPO.branch,
        kind: candidate.kind
      };
      if (found.kind === 'data') {
        const holds = await inspect(found);
        // A repository the user named is theirs to choose; one found by
        // name alone must look like a save repository.
        if (holds === 'foreign' && !candidate.chosen) {
          throw refuse(`${found.owner}/${found.name} exists but is not a Pokédex save repository. Enter a different repository in Save Data, or rename that one.`);
        }
        if (holds === 'foreign') {
          // Chosen, but it already holds other files (often the site's own
          // code): save there, but never add a marker and say it is shared.
          found.kind = 'site';
        } else {
          found.marker = holds === 'ok';
          found.empty = holds === 'empty';
        }
      }
      // Another tab or connect() may have switched tokens meanwhile.
      remember(found, forToken);
      return found;
    }
    throw refuse(chosen
      ? `This token cannot save to ${chosen.owner}/${chosen.name}. Check the repository name, and that the token has Contents read and write access to it.`
      : `No save repository found for ${login}. Create a repository named ${DATA_REPO_NAME} on your GitHub account, give this token Contents read and write access to it, then activate the token again.`);
  }

  /** Resolve once per token; concurrent callers share the same lookup. */
  const ensureRepo = async () => {
    const stored = storedRepo();
    if (stored) { repo = stored; return repo; }
    const forToken = token();
    if (resolving?.token !== forToken) {
      const lookup = resolveRepo(forToken)
        .then(found => { if (token() === forToken) repo = found; return found; })
        .finally(() => { if (resolving?.promise === lookup) resolving = null; });
      resolving = { token: forToken, promise: lookup };
    }
    const found = await resolving.promise;
    if (token() !== forToken) {
      const error = new Error('The GitHub token changed while syncing. Try again.');
      error.status = 'stale';
      throw error;
    }
    return found;
  };

  const fail = (game, error, prefix) => {
    if (error.status === 'stale' || (error.token !== undefined && error.token !== token())) {
      // Started with a token that has since been replaced: never let it
      // clear or report on the new token.
      if (token()) report(game, 'error', 'The GitHub token changed while syncing. Try again.');
      else report(game, 'none', 'Enter a new GitHub token to activate sync.');
    } else if (error.status === 401) {
      storage.remove(TOKEN_KEY);
      storage.remove(shaKey(game));
      forgetRepo();
      report(game, 'error', 'GitHub token is invalid or expired. Enter a new token.');
    } else if (error.status === 'no-repo') {
      report(game, 'error', error.message);
    } else if (error.status === 403 || error.status === 404) {
      report(game, 'error', `${prefix}: GitHub refused access to ${repo.owner}/${repo.name} (${error.message}). Check that the token has Contents read and write access to that repository.`);
    } else if (error.status === 409) {
      // Keep the stale SHA: retrying must keep failing rather than overwrite
      // progress that another device saved in the meantime.
      report(game, 'error', 'The save on GitHub changed since it was loaded. Reload the page to pick it up, then save again.');
    } else {
      report(game, 'error', `${prefix}: ${error.message}`);
    }
  };

  async function save(game) {
    if (!token()) return false;
    if (busy.has(game)) { queued.add(game); return false; }
    busy.add(game);
    report(game, 'busy', 'Saving to GitHub…');
    let ok = false;
    try {
      const forToken = token();
      await ensureRepo();
      await ensureMarker(forToken);
      let sha = storage.get(shaKey(game));
      if (!sha) {
        try { sha = (await getRemote(game)).sha; }
        catch (error) { if (error.status !== 404) throw error; }
      }
      const updatedAt = new Date().toISOString();
      const payload = { version: 1, gameId: game, updatedAt, pokemon: host.getState(game) };
      const body = {
        message: `Update ${game} Pokedex progress`,
        content: toBase64(`${JSON.stringify(payload, null, 2)}\n`),
        branch: repo.branch
      };
      if (sha) body.sha = sha;
      const result = await request(contentsUrl(game), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (result.content?.sha) storage.set(shaKey(game), result.content.sha);
      storage.set(lastKey(game), updatedAt);
      report(game, 'ok', 'Synced');
      ok = true;
    } catch (error) {
      fail(game, error, 'Sync failed');
    } finally {
      busy.delete(game);
      if (queued.delete(game)) save(game);
    }
    return ok;
  }

  async function load(game) {
    activeGame = game;
    if (!token()) { report(game, 'none', 'Enter Token'); return false; }
    report(game, 'busy', 'Loading from GitHub…');
    try {
      await ensureRepo();
      let remote = null;
      let legacy = false;
      try {
        remote = await getRemote(game);
      } catch (error) {
        if (error.status !== 404) throw error;
        if (game === LEGACY_GAME) {
          try { remote = await getLegacy(); legacy = true; }
          catch (legacyError) { if (legacyError.status !== 404) throw legacyError; }
        }
      }
      if (remote) {
        const entries = await host.entries(game);
        host.applyRemote(game, migrateState(entries, remote.state));
        if (legacy) {
          // First sync after the multi-game migration: write the per-game file.
          storage.remove(shaKey(game));
          return save(game);
        }
        storage.set(shaKey(game), remote.sha);
        if (remote.updatedAt) storage.set(lastKey(game), remote.updatedAt);
      } else {
        // No save in this repository yet: the next write creates it.
        storage.remove(shaKey(game));
      }
      report(game, 'ok', 'Synced');
      return true;
    } catch (error) {
      fail(game, error, 'Could not load the GitHub save');
      return false;
    }
  }

  return {
    /** The repository saves go to; it can change after connect(). */
    get repo() { return { owner: repo.owner, name: repo.name, branch: repo.branch }; },
    /** 'data' for a save-only repository, 'site' when saves share a repository with the site's code. */
    get repoKind() { return repo.kind === 'data' ? 'data' : 'site'; },
    /** The repository typed into Save Data ("owner/name"), or ''. */
    get chosenRepo() { const chosen = chosenRepo(); return chosen ? `${chosen.owner}/${chosen.name}` : ''; },
    /** True once the repository for the stored token is known (resolved and remembered). */
    get resolved() { return !!storedRepo(); },
    hasToken: () => !!token(),
    load,
    save,
    /**
     * Store a token and load the active game's save with it. `repoText`
     * ("owner/name", optional) names the save repository; '' clears an
     * earlier choice and undefined leaves it as it is.
     */
    async connect(value, game, repoText) {
      const next = String(value || '').trim();
      if (!next) {
        activeGame = game;
        report(game, token() ? 'error' : 'none', 'Paste your GitHub token first.');
        return false;
      }
      if (repoText !== undefined) {
        const text = String(repoText).trim();
        if (text && !parseRepoName(text)) {
          activeGame = game;
          report(game, 'error', 'Write the save repository as owner/name, for example your-name/pokedex-save.');
          return false;
        }
        if (text) { const chosen = parseRepoName(text); storage.set(CHOSEN_KEY, `${chosen.owner}/${chosen.name}`); }
        else storage.remove(CHOSEN_KEY);
      }
      storage.set(TOKEN_KEY, next);
      storage.remove(shaKey(game));
      forgetRepo();
      return load(game);
    },
    /** Forget the token and every remembered blob SHA. Local progress is kept. */
    disconnect(games = []) {
      queued.clear();
      storage.remove(TOKEN_KEY);
      for (const game of games) storage.remove(shaKey(game));
      forgetRepo();
      if (activeGame) report(activeGame, 'none', 'Enter a new GitHub token to activate sync.');
    }
  };
}
