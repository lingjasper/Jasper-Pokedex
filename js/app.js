/*
 * app.js: the application shell.
 *
 * Two screens, routed on the URL hash:
 *   (no hash)                 the shelf: insert a game cartridge
 *   #<game>                   that game's Regional Pokédex
 *   #<game>-national          its National Pokédex
 *   #<game>-progress          Game Progression
 *   #<game>-notes             Notes
 *
 * The Regional and National Pokédex of a game are two views of ONE
 * collection (core.js: linkDexes). Rendering happens once per view; after
 * that only the elements a change touches are patched. No observers, no
 * polling; listeners are delegated from containers in index.html.
 */
import {
  BOX_SIZE, changedIds, esc, linkDexes, migrateState, nationalEntries, nationalMaxFor,
  parseDex, placeholderArt, progressBy, safeStorage, searchEntries, spriteCandidates, toBoxes
} from './core.js';
import { NEW_REPO_URL, createSync } from './sync.js';
import { createPokedex, familyFor } from './pokedex.js';

const root = document.documentElement;

/*
 * Demo mode (<html data-demo>): no network beyond this folder and no game
 * artwork. Sprites and cartridge labels become generated placeholders, sync
 * is off and Manage PC Box saves to this browser only. Used for previews.
 */
const DEMO = root.hasAttribute('data-demo');

const store = safeStorage((() => { try { return window.localStorage; } catch { return null; } })());
const KEYS = {
  theme: 'jasper-pokedex-theme',
  boot: 'jasper_pokedex_boot',
  layout: 'jasper_pokedex_view',
  shelf: 'jasper_pokedex_shelf_layout',
  banner: 'jasper_pokedex_banner_dismissed',
  sidebar: 'jasper_pokedex_sidebar',
  rightSidebar: 'jasper_pokedex_right_sidebar',
  legacyState: 'b2w2_living_dex_saved_state',
  state: gameId => `jasper_pokedex_state_${gameId}`,
  notes: gameId => `jasper_pokedex_notes_${gameId}`
};
const LEGACY_GAME = 'pokemon-white-2';
const VIEWS = ['regional', 'national', 'progress', 'notes'];
const VIEW_LABELS = { regional: 'Regional Pokédex', national: 'National Pokédex', progress: 'Game Progression', notes: 'Notes' };
const PLATFORM_LABELS = { 'switch-2': 'Nintendo Switch 2', switch: 'Nintendo Switch', '3ds': 'Nintendo 3DS', ds: 'Nintendo DS', gba: 'Game Boy Advance', gb: 'Game Boy' };
const SHELF_TITLES = { 1: 'Nintendo Switch', 2: 'Nintendo 3DS', 3: 'Nintendo DS', 4: 'Game Boy' };
const TYPE_COLORS = {
  normal: '#8a8a59', fire: '#e2711d', water: '#4f7fe0', electric: '#f2c81e', grass: '#5fa83a', ice: '#7fcfcb',
  fighting: '#c22e28', poison: '#a33ea1', ground: '#d9b453', flying: '#8f7fe6', psychic: '#ee4c7c', bug: '#93a516',
  rock: '#a8932f', ghost: '#735797', dragon: '#6f35fc', dark: '#705746', steel: '#9d9db8', fairy: '#cf6fa3'
};
const DARK_INK_TYPES = new Set(['electric', 'ice', 'ground']);
const MULTIPLIER_LABELS = { 4: '4×', 2: '2×', 0.5: '½×', 0.25: '¼×', 0: '0×' };

const $ = id => document.getElementById(id);
const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];
const dom = {
  shelf: $('shelf'), shelfSearch: $('shelfSearch'), shelfResults: $('shelfResults'),
  main: $('main'), gameTitle: $('gameTitle'), gameSub: $('gameSub'),
  collection: $('collection'), summary: $('summary'), content: $('content'),
  boxes: $('boxContainer'), list: $('listContainer'), loadError: $('loadError'),
  progressView: $('progressView'), notesView: $('notesView'), notesInput: $('notesInput'), notesStatus: $('notesStatus'),
  side: $('side'), sideTitle: $('sideTitle'), progressCard: $('progressCard'), assist: $('assist'), scrim: $('scrim'),
  search: $('searchInput'), searchClear: $('searchClear'), results: $('searchResults'),
  boxBtn: $('boxViewBtn'), listBtn: $('listViewBtn'), manageBtn: $('manageBtn'),
  saveMenu: $('saveMenu'), syncStatus: $('syncStatus'), syncLast: $('syncLast'), syncForm: $('syncForm'),
  token: $('githubTokenInput'), saveRepo: $('saveRepoInput'), newRepo: $('newRepoLink'), syncRepo: $('syncRepo'), syncConnect: $('syncConnect'), syncChange: $('syncChange'), syncNote: $('syncNote'),
  saveFile: $('saveFile'), importSave: $('importSave'),
  bulkBar: $('bulkBar'), bulkText: $('bulkText'), bulkCancel: $('bulkCancel'), bulkSave: $('bulkSave'),
  toast: $('toast'), toastIcon: $('toastIcon'), toastMessage: $('toastMessage'), themeColor: $('themeColor')
};

const app = {
  registry: null,
  games: [],
  species: [],
  ctx: null,              // active game: { game, regional, national, link, byId, boxes, state }
  view: 'regional',
  draft: null,
  layout: store.get(KEYS.layout) === 'list' ? 'list' : 'box',
  shelfLayout: store.get(KEYS.shelf) === 'list' ? 'list' : 'grid',
  rendered: { box: '', list: '' },   // which dex each container currently shows
  selected: null,
  restoreRightSidebarAfterEntry: false,
  sheet: null,            // 'entry' | 'steps' | null (below the wide layout)
  loadToken: 0,
  syncState: 'none',
  pendingSyncToast: '',
  suggestToken: 0
};

const wideQuery = window.matchMedia('(min-width: 1280px)');
const panelQuery = window.matchMedia('(min-width: 2000px)');
const phoneQuery = window.matchMedia('(max-width: 699.98px)');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const idle = work => (window.requestIdleCallback ? window.requestIdleCallback(work, { timeout: 2000 }) : setTimeout(work, 600));

const current = () => app.draft || app.ctx?.state || {};
const isCaught = id => !!app.ctx && app.ctx.link.caught(current(), id);
const wasCaught = id => !!app.ctx && app.ctx.link.caught(app.ctx.state, id);
const dexEntries = view => (view === 'national' ? app.ctx.national : app.ctx.regional);
const dexBoxes = view => (view === 'national' ? app.ctx.nationalBoxes : app.ctx.regionalBoxes);
const activeDex = () => (app.view === 'national' ? 'national' : 'regional');

function swap(update) {
  if (!document.startViewTransition || reducedMotion.matches) { update(); return; }
  const transition = document.startViewTransition(update);
  transition.ready.catch(() => {});
  transition.finished.catch(() => {});
}

/* ---------- data ---------- */

async function fetchOk(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`${url} (${response.status})`);
  return response;
}

const gameById = id => app.games.find(game => game.id === id) || null;
const dexPath = game => game.dex || game.id;
const savePath = game => game.save || `saves/${game.id}.json`;

const dexCache = new Map();
function loadDex(game) {
  const path = dexPath(game);
  if (!dexCache.has(path)) {
    const early = window.__jasperBoot;
    const fresh = () => fetchOk(`Pokedexes/${encodeURIComponent(path)}`).then(response => response.text());
    const text = early?.dex && early.dexPath === path ? early.dex.catch(fresh) : fresh();
    const entries = text.then(parseDex).then(list => {
      if (!list.length) throw new Error(`Pokedexes/${path} has no entries`);
      return list;
    });
    entries.catch(() => dexCache.delete(path));
    dexCache.set(path, entries);
  }
  return dexCache.get(path);
}

/** Regional + National entries of a game, and the rule that links them. */
async function loadGameData(game) {
  const regional = await loadDex(game);
  const national = nationalEntries(app.species, nationalMaxFor(game));
  return { regional, national, link: linkDexes(regional, national) };
}

function readStored(game) {
  const own = store.json(KEYS.state(game.id));
  if (own && typeof own === 'object') return own;
  if (game.id === LEGACY_GAME) {
    const legacy = store.json(KEYS.legacyState);
    if (legacy && typeof legacy === 'object') return legacy;
  }
  return null;
}
const writeStored = (gameId, state) => store.set(KEYS.state(gameId), JSON.stringify(state));

async function fetchSnapshot(game) {
  try {
    const response = await fetchOk(savePath(game), { cache: 'no-cache' });
    const payload = await response.json();
    return payload && typeof payload.pokemon === 'object' ? payload.pokemon : null;
  } catch { return null; }
}

/* ---------- services ---------- */

const sync = createSync({
  savePath: gameId => savePath(gameById(gameId) || { id: gameId }),
  entries: async gameId => {
    const data = await loadGameData(gameById(gameId));
    return [...data.regional, ...data.national];
  },
  getState: gameId => (gameId === app.ctx?.game.id ? app.ctx.state : store.json(KEYS.state(gameId), {})),
  applyRemote(gameId, state) {
    writeStored(gameId, state);
    if (gameId === app.ctx?.game.id) adoptState(state);
  },
  onStatus: renderSync
}, { storage: store });

const pokedex = createPokedex({ storage: store });

/* ---------- artwork ---------- */

function spriteTag(entry, { eager = false } = {}) {
  const common = 'class="sprite" width="68" height="56" alt="" decoding="async" draggable="false"';
  if (DEMO) return `<img ${common} src="${placeholderArt(entry.speciesId || entry.id)}">`;
  const [first, ...rest] = spriteCandidates(entry.baseName, entry.form);
  return `<img ${common} src="Sprites/${encodeURIComponent(first)}.png" data-seed="${esc(entry.speciesId || entry.id)}"`
    + `${rest.length ? ` data-next="${esc(rest.join('|'))}"` : ''}${eager ? '' : ' loading="lazy"'}>`;
}

/** Missing sprite: walk the candidates, then use placeholder art. Missing icon: show the drawn fallback. */
function onImageError(event) {
  const img = event.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.hasAttribute('data-fallback')) { img.remove(); return; }
  if (!img.dataset.seed) return;
  const next = (img.dataset.next || '').split('|').filter(Boolean);
  if (next.length) {
    img.dataset.next = next.slice(1).join('|');
    img.src = `Sprites/${encodeURIComponent(next[0])}.png`;
  } else {
    const seed = img.dataset.seed;
    delete img.dataset.seed;
    img.src = placeholderArt(seed);
  }
}

const shortName = game => game?.shortName || String(game?.name || '').replace(/^Pok[eé]mon\s+/i, '');
const monogram = game => shortName(game).split(/[\s-]+/).filter(Boolean).map(word => word[0]).join('').slice(0, 2).toUpperCase();
const hue = game => ((game.generation || 1) * 47 + (game.shelf || 1) * 19 + game.id.length * 7) % 360;

function labelArt(game) {
  if (!DEMO && game.icon && game.icon !== 'Unknown.png') {
    return `<img src="Game Icons/${encodeURIComponent(game.icon)}" width="48" height="48" alt="" loading="lazy">`;
  }
  return `<span class="cart-mono" style="--hue:${hue(game)}">${esc(monogram(game))}</span>`;
}

const cartHTML = game =>
  `<span class="cart" data-platform="${esc(game.platform || 'ds')}" aria-hidden="true"><span class="cart-body"><span class="cart-label">${labelArt(game)}</span></span></span>`;

/* ---------- shelf ---------- */

function gameProgress(game) {
  const state = readStored(game);
  if (!state) return null;
  const done = Object.entries(state).filter(([key, value]) => value === true && !key.startsWith('nat-')).length;
  return done;
}

function renderShelf() {
  const last = store.json(KEYS.boot)?.game;
  const rows = new Map();
  for (const game of app.games) {
    const row = game.shelf || 4;
    if (!rows.has(row)) rows.set(row, []);
    rows.get(row).push(game);
  }
  dom.shelf.classList.toggle('is-list', app.shelfLayout === 'list');
  dom.shelf.innerHTML = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([row, games]) =>
    `<div class="shelf-row" role="list"><h2 class="caption shelf-group-title">${esc(SHELF_TITLES[row] || 'More games')}</h2>`
    + games.map(game => {
      const done = game.enabled ? gameProgress(game) : null;
      const meta = game.enabled
        ? (done != null ? `${done} registered` : 'Ready to play')
        : 'Coming later';
      return `<button type="button" role="listitem" class="cart-btn${game.enabled ? '' : ' is-off'}${game.id === last ? ' is-last' : ''}" data-game="${esc(game.id)}"`
        + ` aria-label="${esc(game.name)}${game.enabled ? '' : ', not available yet'}">`
        + cartHTML(game)
        + `<span><span class="cart-name">${esc(shortName(game))}</span>`
        + `<span class="cart-meta">${esc(PLATFORM_LABELS[game.platform] || '')} · Gen ${game.generation} · ${esc(meta)}</span></span>`
        + `</button>`;
    }).join('') + '</div>'
  ).join('');
  $$('[data-shelf-mode]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.shelfMode === app.shelfLayout)));
}

/** Shelf search: filter cartridges by name, and find a Pokémon across every playable game. */
let shelfSearchToken = 0;
async function runShelfSearch() {
  const query = dom.shelfSearch.value.trim();
  const token = ++shelfSearchToken;
  const q = query.toLowerCase();
  const nameHit = game => game.name.toLowerCase().includes(q) || shortName(game).toLowerCase().includes(q);
  if (!query) {
    dom.shelfResults.hidden = true;
    $$('.cart-btn', dom.shelf).forEach(button => { button.hidden = false; });
    return;
  }
  const playable = app.games.filter(game => game.enabled);
  const datasets = (await Promise.all(playable.map(game =>
    loadGameData(game).then(data => ({ game, data })).catch(() => null)))).filter(Boolean);
  if (token !== shelfSearchToken) return;

  const bySpecies = new Map();
  const gamesWithHits = new Set();
  for (const { game, data } of datasets) {
    const state = migrateState([...data.regional, ...data.national], readStored(game) || {});
    for (const entry of searchEntries(data.national, query, 12)) {
      if (!bySpecies.has(entry.speciesId)) bySpecies.set(entry.speciesId, { entry, games: [] });
      bySpecies.get(entry.speciesId).games.push({ game, id: entry.id, regionalId: data.link.related(entry.id)[0], caught: data.link.caught(state, entry.id), inRegional: data.link.inRegional(entry.id) });
      gamesWithHits.add(game.id);
    }
  }
  const matches = [...bySpecies.values()].slice(0, 8);
  $$('.cart-btn', dom.shelf).forEach(button => {
    const game = gameById(button.dataset.game);
    button.hidden = !nameHit(game) && !gamesWithHits.has(game.id);
  });
  dom.shelfResults.hidden = !matches.length;
  dom.shelfResults.className = 'shelf-results glass';
  dom.shelfResults.innerHTML = matches.map(({ entry, games }) =>
    `<div class="xresult"><span class="xresult-art">${spriteTag(entry, { eager: true })}</span><div>`
    + `<p class="label">${esc(entry.name)} <span class="num">#${esc(entry.num)}</span></p>`
    + `<div class="xresult-games">${games.map(item =>
      `<a class="chip${item.caught ? ' is-caught' : ''}" href="${hashFor(item.game, item.inRegional ? 'regional' : 'national')}" data-open-entry="${esc(item.inRegional ? item.regionalId : item.id)}">`
      + `<svg class="icon" aria-hidden="true"><use href="#i-check"/></svg>${esc(shortName(item.game))}<span class="sr-only">${item.caught ? ', registered' : ', not registered'}</span></a>`).join('')}</div>`
    + `</div></div>`
  ).join('');
}

/* ---------- routing ---------- */

function parseHash() {
  const hash = decodeURIComponent(location.hash.slice(1));
  if (!hash) return null;
  for (const view of VIEWS.slice(1)) {
    if (hash.endsWith(`-${view}`)) {
      const game = gameById(hash.slice(0, -view.length - 1));
      if (game) return { game, view };
    }
  }
  const game = gameById(hash);
  return game ? { game, view: 'regional' } : null;
}

const hashFor = (game, view) => `#${game.id}${view === 'regional' ? '' : `-${view}`}`;

async function route() {
  const target = parseHash();
  if (!target || !target.game.enabled) {
    if (target && !target.game.enabled) toast(`${target.game.name} is not available yet.`);
    if (app.draft) discardDraft();
    closeSheet();
    root.dataset.route = 'shelf';
    document.title = "Jasper's Pokédex";
    renderShelf();
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    return;
  }
  root.dataset.route = 'game';
  if (app.ctx?.game.id !== target.game.id) await openGame(target.game, target.view);
  else showView(target.view);
}

/* ---------- opening a game ---------- */

function discardDraft() {
  const dropped = changedIds(app.ctx.state, app.draft).length;
  leaveManage();
  if (dropped) toast(`Discarded ${dropped} unsaved ${dropped === 1 ? 'change' : 'changes'}`);
}

async function openGame(game, view) {
  if (app.draft) discardDraft();
  closeSheet();
  const token = ++app.loadToken;
  setGameChrome(game, view);
  dom.loadError.hidden = true;
  const stored = readStored(game);
  // Visitors start with an empty collection. The saves committed to this
  // repository belong to one person and are only used by the offline preview.
  const useSnapshot = !stored && DEMO;
  let data;
  let snapshot;
  try {
    [data, snapshot] = await Promise.all([loadGameData(game), useSnapshot ? fetchSnapshot(game) : null]);
  } catch (error) {
    if (token !== app.loadToken) return;
    console.error('[Jasper] Could not load the Pokédex.', error);
    dom.boxes.innerHTML = '';
    dom.list.innerHTML = '';
    dom.loadError.innerHTML = `<strong>${esc(game.name)} could not be loaded</strong>Check your connection and try again.<br><button type="button" data-retry>Try again</button>`;
    dom.loadError.hidden = false;
    return;
  }
  if (token !== app.loadToken) return;

  const all = [...data.regional, ...data.national];
  const state = migrateState(all, stored || snapshot || {});
  if (stored && JSON.stringify(stored) !== JSON.stringify(state)) writeStored(game.id, state);

  app.ctx = {
    game,
    ...data,
    byId: new Map(all.map(entry => [entry.id, entry])),
    index: new Map([...data.regional.map((e, i) => [e.id, i]), ...data.national.map((e, i) => [e.id, i])]),
    regionalBoxes: toBoxes(data.regional),
    nationalBoxes: toBoxes(data.national),
    state
  };
  app.rendered = { box: '', list: '' };
  app.selected = null;
  store.set(KEYS.boot, JSON.stringify({ game: game.id, dex: dexPath(game) }));
  showView(view, { initial: true });
  if (DEMO) renderSync({ state: 'demo' });
  else sync.load(game.id);
}

function setGameChrome(game, view = app.view) {
  $$('[data-game-name]').forEach(node => { node.textContent = game.name; });
  $$('[data-game-icon]').forEach(node => { node.innerHTML = labelArt(game); });
  $$('[data-cart]').forEach(node => { node.innerHTML = cartHTML(game); });
  dom.gameTitle.textContent = game.name;
}

/* ---------- views ---------- */

function showView(view, { initial = false } = {}) {
  const changed = view !== app.view || initial;
  app.view = view;
  const game = app.ctx.game;
  dom.gameTitle.textContent = game.name;
  document.title = `${game.name} · ${VIEW_LABELS[view]} · Jasper's Pokédex`;
  dom.gameSub.textContent = view === 'regional' ? (game.regionalDex || 'Regional Pokédex') : VIEW_LABELS[view];
  $$('[data-view]').forEach(link => {
    link.href = hashFor(game, link.dataset.view);
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  const isDex = view === 'regional' || view === 'national';
  const apply = () => {
    dom.collection.hidden = !isDex;
    dom.progressView.hidden = view !== 'progress';
    dom.notesView.hidden = view !== 'notes';
    if (isDex) renderDex();
    if (view === 'progress') renderProgress();
    if (view === 'notes') renderNotes();
    refreshCounts();
    if (!app.selected) renderAssist();
  };
  if (changed && !initial) {
    if (app.selected) closeEntry();
    clearSearch();
    swap(apply);
    dom.content.scrollTop = 0;
    dom.side.scrollTop = 0;
    window.scrollTo({ top: 0, behavior: 'auto' });
  } else apply();
}

function renderDex() {
  const dex = activeDex();
  const target = app.layout === 'list' ? 'list' : 'box';
  if (app.rendered[target] !== dex) {
    if (target === 'box') renderBoxes(dex); else renderList(dex);
    app.rendered[target] = dex;
  }
  dom.boxes.hidden = target !== 'box';
  dom.list.hidden = target !== 'list';
  dom.boxBtn.setAttribute('aria-pressed', String(target === 'box'));
  dom.listBtn.setAttribute('aria-pressed', String(target === 'list'));
  if (app.draft) changedIdsAll().forEach(paintEntry);
  if (app.selected) markSelected(app.selected, true);
}

const entryLabel = entry =>
  `${entry.baseName}${entry.form ? `, ${entry.form}` : ''}, number ${entry.num}, ${isCaught(entry.id) ? 'registered' : 'not registered'}`;

const MARKS = '<svg class="mark mark-check" aria-hidden="true"><use href="#i-check"/></svg><svg class="mark mark-minus" aria-hidden="true"><use href="#i-minus"/></svg>';

function slotHTML(entry, eager) {
  return `<button type="button" class="slot${stateClass(entry.id)}" data-id="${esc(entry.id)}" title="${esc(entry.name)}" aria-label="${esc(entryLabel(entry))}">`
    + `<span class="slot-name">${esc(entry.baseName)}</span>`
    + `<span class="slot-art">${spriteTag(entry, { eager })}</span>`
    + `<span class="slot-meta"><span class="slot-num">${MARKS}${esc(entry.num)}</span>`
    + `<span class="slot-form">${esc(entry.form)}</span></span></button>`;
}

function stateClass(id) {
  const caught = isCaught(id);
  const pending = !!app.draft && caught !== wasCaught(id);
  return `${caught ? ' is-caught' : ''}${pending ? (caught ? ' is-pending' : ' is-removing') : ''}`;
}

const boxRange = box => (box.items.length ? `#${box.first}–#${box.last}` : 'Empty');
const boxCount = box => box.items.reduce((n, entry) => n + (isCaught(entry.id) ? 1 : 0), 0);

function renderBoxes(dex) {
  const empty = '<span class="slot is-empty" aria-hidden="true"></span>';
  dom.boxes.innerHTML = dexBoxes(dex).map(box => {
    const n = box.index + 1;
    const done = boxCount(box);
    return `<section class="box${done && done === box.items.length ? ' is-complete' : ''}" id="box-${n}" data-box="${box.index}" aria-labelledby="box-${n}-title">`
      + `<header class="box-head"><h2 class="box-title" id="box-${n}-title">Box ${n} - ${boxRange(box)}</h2>`
      + `<span class="box-count" data-count>${done}/${box.items.length}</span></header>`
      + `<div class="box-grid">${box.items.map(entry => slotHTML(entry, box.index < 2)).join('')}${empty.repeat(Math.max(0, BOX_SIZE - box.items.length))}</div></section>`;
  }).join('');
  dom.boxes.removeAttribute('aria-busy');
}

function rowHTML(entry) {
  return `<button type="button" class="row${stateClass(entry.id)}" data-id="${esc(entry.id)}" aria-label="${esc(entryLabel(entry))}">`
    + `<svg class="status-dot" aria-hidden="true"><use href="#i-check"/></svg><span class="row-art">${spriteTag(entry)}</span>`
    + `<span class="num">${esc(entry.num)}</span><span class="label">${esc(entry.baseName)}</span>`
    + `<span class="form">${esc(entry.form)}</span></button>`;
}

function renderList(dex) {
  dom.list.innerHTML = dexBoxes(dex).map(box => {
    const n = box.index + 1;
    const done = boxCount(box);
    return `<section class="list-group${done && done === box.items.length ? ' is-complete' : ''}" data-box="${box.index}" aria-labelledby="list-${n}-title">`
      + `<header class="list-head"><h2 class="list-title" id="list-${n}-title">Box ${n} - ${boxRange(box)}</h2>`
      + `<span class="box-count" data-count>${done}/${box.items.length}</span></header>`
      + `<div class="list-rows">${box.items.map(rowHTML).join('')}</div></section>`;
  }).join('');
}

/** Counts, meters, progress card, summary. Cheap enough to redo on every change. */
function refreshCounts() {
  if (!app.ctx) return;
  const dex = activeDex();
  const stats = progressBy(dexEntries(dex), isCaught);
  const title = dex === 'national' ? 'National Pokédex' : (app.ctx.game.regionalDex || 'Regional Pokédex');
  dom.sideTitle.textContent = title;
  const meter = `<div class="meter" aria-hidden="true"><i style="--p:${stats.total ? stats.done / stats.total : 0}"></i></div>`;
  const rest = stats.remaining ? `${stats.percent}%<span class="rest-word"> registered</span>, ${stats.remaining} to go` : 'Complete';
  dom.progressCard.innerHTML = `<p class="progress-count">${stats.done} of ${stats.total}</p>${meter}<p class="progress-desc">${rest}</p>`;
  const isDex = app.view === 'regional' || app.view === 'national';
  dom.summary.hidden = !isDex;
  dom.summary.innerHTML = `<button type="button" class="summary-trigger" data-expand-sidebar aria-label="Open Pokédex progress details: ${stats.done} of ${stats.total} registered">`
    + `<span class="summary-count">${stats.done} of ${stats.total}</span>${meter}<span class="summary-rest">${rest}</span></button>`;

  for (const view of [dom.boxes, dom.list]) {
    const boxes = dexBoxes(view === dom.boxes ? app.rendered.box || dex : app.rendered.list || dex);
    $$('[data-box]', view).forEach(section => {
      const box = boxes[section.dataset.box];
      if (!box) return;
      const count = boxCount(box);
      section.querySelector('[data-count]').textContent = `${count}/${box.items.length}`;
      section.classList.toggle('is-complete', count > 0 && count === box.items.length);
    });
  }
  if (app.view === 'progress') renderProgress();
}

/** Bring every element showing `id` (and its linked Regional/National entries) in line with the state. */
function paintEntry(id) {
  if (!app.ctx) return;
  for (const related of app.ctx.link.related(id)) {
    const entry = app.ctx.byId.get(related);
    const caught = isCaught(related);
    const pending = !!app.draft && caught !== wasCaught(related);
    $$(`[data-id="${CSS.escape(related)}"]`).forEach(element => {
      element.classList.toggle('is-caught', caught);
      element.classList.toggle('is-pending', pending && caught);
      element.classList.toggle('is-removing', pending && !caught);
      if (entry && element.hasAttribute('aria-label')) element.setAttribute('aria-label', entryLabel(entry));
    });
  }
  if (app.selected && app.ctx.link.related(id).includes(app.selected)) updateEntryStatus();
}

function changedIdsAll() {
  return changedIds(app.ctx.state, app.draft || app.ctx.state);
}

function adoptState(next) {
  const before = current();
  app.ctx.state = next;
  changedIds(before, current()).forEach(paintEntry);
  if (app.draft) changedIdsAll().forEach(paintEntry);
  refreshCounts();
  updateBulkBar();
}

function setLayout(layout) {
  if (layout === app.layout) return;
  const anchor = visibleBoxIndex();
  swap(() => {
    app.layout = layout;
    store.set(KEYS.layout, layout);
    renderDex();
    refreshCounts();
    if (anchor > 0) gotoBox(anchor, 'auto');
  });
}

function visibleBoxIndex() {
  const view = app.layout === 'list' ? dom.list : dom.boxes;
  for (const section of $$('[data-box]', view)) {
    if (section.getBoundingClientRect().bottom > 120) return Number(section.dataset.box);
  }
  return 0;
}

function gotoBox(index, behavior) {
  const view = app.layout === 'list' ? dom.list : dom.boxes;
  view.querySelector(`[data-box="${index}"]`)?.scrollIntoView({ behavior: behavior || (reducedMotion.matches ? 'auto' : 'smooth'), block: 'start' });
}

/* ---------- Game Progression, Notes ---------- */

function renderProgress() {
  const regional = progressBy(app.ctx.regional, isCaught);
  const national = progressBy(app.ctx.national, isCaught);
  const card = (title, stats, view) =>
    `<a class="card" href="${hashFor(app.ctx.game, view)}"><h2 class="card-title">${esc(title)}</h2>`
    + `<p class="stat-big">${stats.done} of ${stats.total}</p>`
    + `<div class="meter" aria-hidden="true"><i style="--p:${stats.total ? stats.done / stats.total : 0}"></i></div>`
    + `<p class="caption" style="margin-top:10px">${stats.remaining ? `${stats.percent}% registered, ${stats.remaining} to go` : 'Complete'}</p></a>`;
  const bars = app.ctx.regionalBoxes.map(box => {
    const count = boxCount(box);
    const size = box.items.length;
    return `<button type="button" class="box-bar" data-goto-box="${box.index}"><span>Box ${box.index + 1}</span>`
      + `<span class="meter"><i style="--p:${size ? count / size : 0}"></i></span><span>${count}/${size}</span></button>`;
  }).join('');
  dom.progressView.innerHTML = `<div class="stats">${card(app.ctx.game.regionalDex || 'Regional Pokédex', regional, 'regional')}${card('National Pokédex', national, 'national')}</div>`
    + `<section class="card"><h2 class="card-title">Regional boxes</h2><p class="caption">Select a box to open it.</p><div class="box-bars">${bars}</div></section>`;
}

let notesTimer = 0;
function renderNotes() {
  dom.notesInput.value = store.get(KEYS.notes(app.ctx.game.id)) || '';
  dom.notesStatus.textContent = 'Saved in this browser.';
}

/* ---------- Manage PC Box ---------- */

const canManage = () => DEMO || (sync.hasToken() && app.syncState !== 'busy');

function updateManageButton() {
  dom.manageBtn.setAttribute('aria-pressed', String(!!app.draft));
  dom.manageBtn.setAttribute('aria-disabled', String(!canManage()));
  dom.manageBtn.title = canManage() ? 'Catch or release Pokémon, then save once' : 'Activate a GitHub token in Save Data to manage your PC';
}

function updateBulkBar() {
  const on = !!app.draft;
  dom.bulkBar.hidden = !on;
  document.body.classList.toggle('is-managing', on);
  if (!on) return;
  const n = changedIdsAll().length;
  dom.bulkText.textContent = n ? `${n} unsaved ${n === 1 ? 'change' : 'changes'}` : 'Catch or release your Pokémon.';
  dom.bulkSave.textContent = n ? `Save ${n} ${n === 1 ? 'change' : 'changes'}` : 'Save changes';
  dom.bulkSave.disabled = !n;
}

function enterManage() {
  if (app.draft || !app.ctx) return;
  if (!canManage()) {
    toast(app.syncState === 'busy' ? 'Sync is in progress. Try again in a moment.' : 'Activate a GitHub token in Save Data to manage your PC.');
    if (app.syncState !== 'busy') openSaveMenu($$('.game-view [data-save-toggle]')[0]);
    return;
  }
  closeEntry();
  app.draft = { ...app.ctx.state };
  updateManageButton();
  updateBulkBar();
}

function leaveManage() {
  if (!app.draft) return;
  const touched = changedIdsAll();
  app.draft = null;
  touched.forEach(paintEntry);
  refreshCounts();
  updateManageButton();
  updateBulkBar();
}

function commitManage() {
  if (!app.draft) return;
  const touched = changedIdsAll();
  if (!touched.length) return;
  app.ctx.state = app.draft;
  app.draft = null;
  writeStored(app.ctx.game.id, app.ctx.state);
  touched.forEach(paintEntry);
  refreshCounts();
  updateManageButton();
  updateBulkBar();
  if (DEMO) toast(`Saved ${touched.length} ${touched.length === 1 ? 'change' : 'changes'} in this browser`, 'success');
  else {
    app.pendingSyncToast = `${touched.length} ${touched.length === 1 ? 'change' : 'changes'} saved to your Pokédex.`;
    sync.save(app.ctx.game.id);
  }
  if (!app.selected) renderAssist();
}

function toggleDraft(id) {
  if (!app.draft || !app.ctx.byId.has(id)) return;
  app.ctx.link.toggle(app.draft, id);
  paintEntry(id);
  refreshCounts();
  updateBulkBar();
}

/* ---------- right column: Pokédex entry and next steps ---------- */

function markSelected(id, on) {
  $$(`.slot[data-id="${CSS.escape(id)}"], .row[data-id="${CSS.escape(id)}"]`).forEach(element => element.classList.toggle('is-selected', on));
}

function updateEntryStatus() {
  const tag = dom.assist.querySelector('[data-status]');
  if (!tag || !app.selected) return;
  const caught = isCaught(app.selected);
  tag.classList.toggle('is-caught', caught);
  tag.textContent = caught ? 'Registered' : 'Not registered';
}

const typeTag = type =>
  `<span class="tag type"${DARK_INK_TYPES.has(type) ? ' data-ink="dark"' : ''} style="--type:${TYPE_COLORS[type] || '#64748b'}">${esc(type)}</span>`;

function whereHTML(detail) {
  if (!detail.hasLocationData) return '<p>Location data is not available for this game yet.</p>';
  if (!detail.locations.length) return '<p>Not found in the wild in this generation.</p>';
  const group = item => `<h4 class="where-game">${esc(item.game)}</h4>` + item.places.map(place =>
    `<div class="place"><p class="place-name">${esc(place.place)}</p>` + place.rows.map(row =>
      `<div class="place-row"><span>${esc(row.method)}${row.conditions ? `<small>${esc(row.conditions)}</small>` : ''}</span><span>${esc(row.chance)}</span><span>${esc(row.levels)}</span></div>`
    ).join('') + '</div>'
  ).join('');
  const own = app.ctx.game.id.replace(/^pokemon-/, '');
  const mine = detail.locations.filter(item => item.version === own);
  const others = detail.locations.filter(item => item.version !== own);
  if (!mine.length) return others.map(group).join('');
  return mine.map(group).join('')
    + (others.length ? `<details><summary>Also in ${esc(others.map(item => item.game).join(', '))}</summary>${others.map(group).join('')}</details>` : '');
}

function detailBodyHTML(entry, detail) {
  const evolution = detail.evolution.length
    ? `<ol class="evo">${detail.evolution.map(step => {
      const name = (slug, label) => `<span${slug === detail.species ? ' class="is-current"' : ''}>${esc(label)}</span>`;
      return `<li><span class="evo-names">${name(step.from, step.fromName)} → ${name(step.to, step.toName)}</span>`
        + `<span>${esc(step.how.join(' or ') || 'Special condition')}</span></li>`;
    }).join('')}</ol>`
    : `<p>${esc(entry.baseName)} does not evolve.</p>`;
  const matchups = detail.damage.length
    ? detail.damage.map(group =>
      `<div class="matchup"><span class="matchup-x">${MULTIPLIER_LABELS[group.multiplier] || `${group.multiplier}×`}</span>`
      + `<span class="matchup-types">${group.types.map(typeTag).join('')}</span></div>`).join('')
    : '<p>Takes normal damage from every type.</p>';
  const facts = [
    ['National Dex', detail.national != null ? `#${String(detail.national).padStart(3, '0')}` : '—'],
    ['Capture rate', detail.captureRate ?? '—'],
    ['Egg steps', detail.eggSteps != null ? detail.eggSteps.toLocaleString('en-US') : detail.eggCycles != null ? `${detail.eggCycles} cycles` : '—']
  ].map(([term, value]) => `<div><dt>${esc(term)}</dt><dd>${esc(value)}</dd></div>`).join('');
  const held = detail.heldItems.length
    ? `<section class="section"><h3>Wild held items</h3><dl class="facts">${detail.heldItems.map(item =>
      `<div><dt>${esc(item.item)}</dt><dd>${item.rarity ? `${esc(item.rarity)}%` : '—'}</dd></div>`).join('')}</dl></section>`
    : '';
  return `<section class="section"><h3>Evolution</h3>${evolution}</section>`
    + `<section class="section"><h3>Where to find it</h3>${whereHTML(detail)}</section>`
    + `<section class="section"><h3>Damage taken${detail.generation ? ` in generation ${detail.generation}` : ''}</h3>${matchups}</section>`
    + `<section class="section"><h3>Catching and breeding</h3><dl class="facts">${facts}</dl></section>`
    + held;
}

const SKELETON = '<section class="section" aria-hidden="true"><div class="skeleton-line" style="width:38%"></div><div class="skeleton-line"></div><div class="skeleton-line" style="width:72%"></div></section>';

function locate(id) {
  const entry = app.ctx.byId.get(id);
  const index = app.ctx.index.get(id) ?? 0;
  return { entry, box: Math.floor(index / BOX_SIZE) + 1, slot: (index % BOX_SIZE) + 1 };
}

function syncRightSidebarToggle() {
  const collapsed = document.documentElement.dataset.rightSidebar === 'collapsed';
  const label = collapsed ? 'Expand Pokédex sidebar' : 'Collapse Pokédex sidebar';
  $$('[data-right-sidebar-toggle]').forEach(toggle => {
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('title', label);
  });
}

function setRightSidebarCollapsed(collapsed, { persist = false } = {}) {
  const root = document.documentElement;
  root.dataset.rightSidebar = collapsed ? 'collapsed' : 'expanded';
  if (persist) store.set(KEYS.rightSidebar, collapsed ? 'collapsed' : 'expanded');
  syncRightSidebarToggle();
}

function revealRightSidebarForEntry() {
  const root = document.documentElement;
  if (!wideQuery.matches || root.dataset.rightSidebar !== 'collapsed') return;
  app.restoreRightSidebarAfterEntry = true;
  setRightSidebarCollapsed(false);
}

function restoreRightSidebarAfterEntry() {
  if (!app.restoreRightSidebarAfterEntry) return;
  app.restoreRightSidebarAfterEntry = false;
  setRightSidebarCollapsed(true);
}

async function openEntry(id) {
  if (!app.ctx?.byId.has(id)) return;
  revealRightSidebarForEntry();
  if (app.selected) markSelected(app.selected, false);
  app.selected = id;
  markSelected(id, true);
  const { entry, box, slot } = locate(id);
  const dexName = entry.national ? 'National Pokédex' : (app.ctx.game.regionalDex || 'Regional Pokédex');
  dom.assist.innerHTML = `<div class="entry-grip" data-grip aria-hidden="true"></div>`
    + `<header class="entry-head" data-grip><div class="entry-stage">${spriteTag(entry, { eager: true })}</div>`
    + `<div><h2 class="entry-name">${esc(entry.baseName)}${entry.form ? `<span class="form">${esc(entry.form)}</span>` : ''}</h2>`
    + `<p class="entry-meta">#${esc(entry.num)} in the ${esc(dexName)}, box ${box} slot ${slot}</p></div>`
    + `<button type="button" class="round-btn entry-close" data-close aria-label="Close Pokédex entry"><svg class="icon" aria-hidden="true"><use href="#i-close"/></svg></button></header>`
    + `<div class="tags"><span data-types></span><span class="tag" data-status></span></div>`
    + `<div data-body aria-live="polite" style="display:grid;gap:12px">${SKELETON.repeat(3)}</div>`;
  updateEntryStatus();
  openSheet('entry');

  const body = dom.assist.querySelector('[data-body]');
  const types = dom.assist.querySelector('[data-types]');
  if (DEMO) {
    types.remove();
    body.innerHTML = '<section class="section"><h3>Pokédex data</h3><p>On the live site this panel loads evolution, wild locations, type matchups and catch data from PokéAPI.</p></section>';
    return;
  }
  const game = app.ctx.game;
  try {
    const names = new Map(app.ctx.national.map(e => [e.speciesId, e.baseName]));
    const detail = await pokedex.load(game.id, entry, names);
    if (app.selected !== id || app.ctx.game !== game) return;
    types.outerHTML = detail.types.map(typeTag).join('');
    body.innerHTML = detailBodyHTML(entry, detail);
  } catch (error) {
    if (app.selected !== id || app.ctx.game !== game) return;
    body.innerHTML = `<section class="section"><h3>Pokédex data is unavailable</h3><p>${esc(error.message || 'PokéAPI could not be reached.')}</p>`
      + `<p>Your collection is not affected.</p><button type="button" class="retry" data-retry-entry="${esc(id)}">Try again</button></section>`;
  }
}

function closeEntry({ restoreFocus = false } = {}) {
  if (!app.selected) return;
  const id = app.selected;
  markSelected(id, false);
  app.selected = null;
  closeSheet();
  restoreRightSidebarAfterEntry();
  renderAssist();
  if (restoreFocus) $$(`[data-id="${CSS.escape(id)}"]`).find(el => el.offsetParent)?.focus({ preventScroll: true });
}

function openSheet(kind) {
  app.sheet = kind;
  if (wideQuery.matches) return;
  dom.side.classList.add('is-open');
  dom.scrim.classList.add('is-on');
  dom.main.inert = true;
  dom.assist.focus({ preventScroll: true });
}

function closeSheet() {
  app.sheet = null;
  dom.side.classList.remove('is-open', 'is-dragging');
  dom.side.style.transform = '';
  dom.scrim.classList.remove('is-on');
  dom.main.inert = false;
}

/**
 * Next steps for the active Pokédex. With PokéAPI available: for the first
 * unregistered entries, say where to catch them, or which registered
 * Pokémon to evolve or breed. Computed from data; not a language model.
 */
async function renderAssist() {
  if (!app.ctx || app.selected) return;
  const token = ++app.suggestToken;
  const dex = activeDex();
  const missing = dexEntries(dex).filter(entry => !isCaught(entry.id)).slice(0, 3);
  const intro = '<h2 class="assist-title">Pokédex + Suggestions</h2>'
    + '<p class="body">Select a Pokémon to view its Pokédex entry here.</p>'
    + '<p class="body">Suggestions use your living dex in this game to pick what to register next.</p>';
  if (!missing.length) {
    dom.assist.innerHTML = `${intro}<p class="assist-sub">This Pokédex is complete.</p>`;
    return;
  }
  const row = (entry, badge, title, detail) =>
    `<button type="button" class="suggestion" data-suggest="${esc(entry.id)}"><span class="suggestion-art" aria-hidden="true">${spriteTag(entry, { eager: true })}</span>`
    + `<span class="suggestion-row"><span class="badge">${esc(badge)}</span><span class="suggestion-copy"><strong>${esc(title)}</strong><span>${esc(detail)}</span></span>`
    + `<svg class="suggestion-go" aria-hidden="true"><use href="#i-arrow"/></svg></span></button>`;
  const quick = entry => { const { box, slot } = locate(entry.id); return row(entry, 'Next', `Register ${entry.baseName}`, `#${entry.num}, box ${box} slot ${slot}`); };
  dom.assist.innerHTML = `${intro}<p class="assist-sub">Here are some recommended next steps:</p><div class="suggestions">${missing.map(quick).join('')}</div>`;
  if (DEMO || !familyFor(app.ctx.game.id)) return;

  const game = app.ctx.game;
  const names = new Map(app.ctx.national.map(e => [e.speciesId, e.baseName]));
  const registeredSpecies = new Set(app.ctx.national.filter(e => isCaught(e.id)).map(e => e.speciesId));
  const own = game.id.replace(/^pokemon-/, '');
  const rows = await Promise.all(missing.map(async entry => {
    try {
      const detail = await pokedex.load(game.id, entry, names);
      const here = detail.locations.find(item => item.version === own);
      if (here?.places.length) {
        const place = here.places[0];
        return row(entry, 'Ball', `Catch ${entry.baseName}`, `at ${place.place}${place.rows[0]?.levels ? `, ${place.rows[0].levels}` : ''}`);
      }
      const from = detail.evolution.find(step => step.to === detail.species && registeredSpecies.has(step.from));
      if (from) return row(entry, 'Exp', `Evolve ${from.fromName}`, from.how.join(' or ') || 'special condition');
      const to = detail.evolution.find(step => step.from === detail.species && registeredSpecies.has(step.to));
      if (to) return row(entry, 'Egg', `Breed ${to.toName}`, `to hatch ${entry.baseName}`);
      return row(entry, 'Trade', `Trade for ${entry.baseName}`, 'Not found in the wild in this game');
    } catch { return quick(entry); }
  }));
  if (token !== app.suggestToken || app.selected) return;
  const list = dom.assist.querySelector('.suggestions');
  if (list) list.innerHTML = rows.join('');
}

function bindSheetDrag() {
  let startY = 0;
  let delta = 0;
  let dragging = false;
  dom.assist.addEventListener('pointerdown', event => {
    if (!phoneQuery.matches || !event.target.closest('[data-grip]') || event.target.closest('button')) return;
    dragging = true;
    startY = event.clientY;
    delta = 0;
    dom.side.classList.add('is-dragging');
    event.target.setPointerCapture?.(event.pointerId);
  });
  dom.assist.addEventListener('pointermove', event => {
    if (!dragging) return;
    delta = Math.max(0, event.clientY - startY);
    dom.side.style.transform = `translateY(${delta}px)`;
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    dom.side.classList.remove('is-dragging');
    dom.side.style.transform = '';
    if (delta > 90) { if (app.selected) closeEntry({ restoreFocus: true }); else closeSheet(); }
  };
  dom.assist.addEventListener('pointerup', end);
  dom.assist.addEventListener('pointercancel', end);
}

/* ---------- in-game search ---------- */

function activateEntry(id) {
  if (app.draft) toggleDraft(id);
  else if (app.selected === id) closeEntry();
  else openEntry(id);
}

function renderResults() {
  const query = dom.search.value;
  dom.searchClear.hidden = !query;
  if (!query.trim() || !app.ctx) { closeResults(); return; }
  const matches = searchEntries(dexEntries(activeDex()), query);
  dom.results.innerHTML = matches.length
    ? matches.map(entry =>
      `<div class="result" role="option"><button type="button" class="result-main${stateClass(entry.id)}" data-id="${esc(entry.id)}">`
      + `<svg class="status-dot" aria-hidden="true"><use href="#i-check"/></svg><span class="num">#${esc(entry.num)}</span>`
      + `<span class="label">${esc(entry.baseName)}${entry.form ? ` <span class="form">${esc(entry.form)}</span>` : ''}</span></button>`
      + `<button type="button" class="result-jump" data-jump="${esc(entry.id)}" aria-label="Jump to ${esc(entry.name)}">Jump</button></div>`).join('')
    : `<p class="result-empty">No Pokémon in this Pokédex matches “${esc(query.trim())}”.</p>`;
  dom.results.hidden = false;
  dom.search.setAttribute('aria-expanded', 'true');
}
function closeResults() { dom.results.hidden = true; dom.search.setAttribute('aria-expanded', 'false'); }
function clearSearch() { dom.search.value = ''; dom.searchClear.hidden = true; closeResults(); }

function jumpTo(id, { open = false } = {}) {
  closeResults();
  dom.search.blur();
  const view = app.layout === 'list' ? dom.list : dom.boxes;
  const target = view.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!target) return;
  target.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'center' });
  target.classList.remove('is-jumped');
  requestAnimationFrame(() => target.classList.add('is-jumped'));
  target.addEventListener('animationend', () => target.classList.remove('is-jumped'), { once: true });
  target.focus({ preventScroll: true });
  if (open && !app.draft) openEntry(id);
}

/* ---------- Save Data menu, theme, toast, sync status ---------- */

let saveTrigger = null;
function openSaveMenu(trigger) {
  if (!trigger) return;
  saveTrigger = trigger;
  const rect = trigger.getBoundingClientRect();
  dom.saveMenu.style.top = `${Math.round(rect.bottom + 8)}px`;
  dom.saveMenu.style.right = `${Math.max(12, Math.round(window.innerWidth - rect.right))}px`;
  dom.saveFile.hidden = !app.ctx || root.dataset.route !== 'game';
  dom.saveMenu.hidden = false;
  $$('[data-save-toggle]').forEach(button => button.setAttribute('aria-expanded', String(button === trigger)));
}
function closeSaveMenu() {
  dom.saveMenu.hidden = true;
  $$('[data-save-toggle]').forEach(button => button.setAttribute('aria-expanded', 'false'));
}

function applyTheme(theme) {
  root.dataset.theme = theme;
  const dark = theme === 'dark';
  $$('[data-theme-label]').forEach(label => { label.textContent = dark ? 'Light Mode' : 'Dark Mode'; });
  $$('[data-theme-toggle]').forEach(button => button.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode'));
  dom.themeColor?.setAttribute('content', dark ? '#0f131a' : '#eef3fa');
}

let toastTimer = 0;
function toast(message, tone = 'neutral') {
  clearTimeout(toastTimer);
  dom.toast.hidden = true;
  requestAnimationFrame(() => {
    dom.toast.dataset.tone = tone;
    dom.toastIcon.setAttribute('href', tone === 'warning' ? '#i-sync-warn' : tone === 'error' ? '#i-close' : '#i-check');
    dom.toastMessage.textContent = message;
    dom.toast.hidden = false;
    toastTimer = setTimeout(() => { dom.toast.hidden = true; }, 2800);
  });
}

const SYNC_ICONS = { none: '#i-sync-token-needed', ok: '#i-check', busy: '#i-sync-inprogress', error: '#i-sync-warn', demo: '#i-check' };

function renderSync({ state, label, message, lastSynced }) {
  app.syncState = state;
  const hadPendingToast = !!app.pendingSyncToast;
  const { owner, name } = sync.repo;
  $$('[data-github]').forEach(link => {
    link.href = `https://github.com/${owner}/${name}`;
    link.hidden = false;
  });
  $$('[data-save-toggle]').forEach(button => {
    button.dataset.sync = state;
    button.setAttribute('aria-label', `Save Data: ${state === 'demo' ? 'saved in this browser' : label}`);
  });
  $$('[data-sync-icon]').forEach(use => use.setAttribute('href', SYNC_ICONS[state] || SYNC_ICONS.none));
  if (app.pendingSyncToast && (state === 'ok' || state === 'error')) {
    const successMessage = app.pendingSyncToast;
    app.pendingSyncToast = '';
    if (state === 'ok') toast(successMessage, 'success');
    else toast(message || 'The changes could not be synced.', sync.hasToken() ? 'warning' : 'error');
  }
  if (state === 'demo') {
    dom.syncStatus.textContent = 'Preview: saved in this browser';
    dom.syncLast.textContent = '';
    dom.syncForm.hidden = true;
    $('exportSave').hidden = true;   // previews cannot hand out files; Copy save still works
    dom.syncNote.textContent = 'On the live site, Manage PC Box saves to saves/<game>.json in your sync repository. In this preview, changes stay in this browser and artwork is replaced by placeholders.';
    updateManageButton();
    return;
  }
  dom.syncStatus.textContent = message || label;
  const when = lastSynced ? new Date(lastSynced) : null;
  dom.syncLast.textContent = when && !Number.isNaN(when.getTime())
    ? `Last saved ${when.toLocaleString('en-US', { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}`
    : '';
  const active = sync.hasToken();
  dom.token.disabled = active;
  dom.token.type = active ? 'text' : 'password';
  dom.token.value = active ? '••••••••••••••••' : (state === 'error' ? dom.token.value : '');
  dom.syncConnect.hidden = active;
  dom.syncChange.hidden = !active;
  dom.saveRepo.disabled = active;
  if (active || state !== 'error') dom.saveRepo.value = sync.chosenRepo;
  dom.newRepo.hidden = active;
  // Until the token's repository is resolved, sync.repo is only the page's guess.
  dom.syncRepo.hidden = !active || state === 'error' || !sync.resolved;
  dom.syncRepo.textContent = sync.repoKind === 'data'
    ? `Saving to ${owner}/${name}.`
    : `Saving to ${owner}/${name}, which also holds the site's code. To keep your saves separate, create a pokedex-save repository, give your token access to it, then choose Change Token.`;
  updateManageButton();
  if (state === 'error' && message && !hadPendingToast) toast(message, sync.hasToken() ? 'warning' : 'error');
}

/* ---------- save file export / import ---------- */

function savePayload() {
  return { version: 1, gameId: app.ctx.game.id, updatedAt: new Date().toISOString(), pokemon: app.ctx.state };
}

function exportSave() {
  if (!app.ctx) return;
  const blob = new Blob([`${JSON.stringify(savePayload(), null, 2)}\n`], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `${app.ctx.game.id}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function copySave() {
  if (!app.ctx) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(savePayload(), null, 2));
    toast('Save copied');
  } catch { toast('Copying is blocked here. Use Download save file.'); }
}

async function importSave(file) {
  if (!file || !app.ctx) return;
  try {
    const payload = JSON.parse(await file.text());
    if (!payload || typeof payload.pokemon !== 'object') throw new Error('This file has no "pokemon" section.');
    if (payload.gameId && payload.gameId !== app.ctx.game.id) throw new Error(`This save is for ${gameById(payload.gameId)?.name || payload.gameId}.`);
    const state = migrateState([...app.ctx.regional, ...app.ctx.national], payload.pokemon);
    if (app.draft) leaveManage();
    writeStored(app.ctx.game.id, state);
    adoptState(state);
    if (DEMO || !sync.hasToken()) toast(`Imported ${Object.values(state).filter(Boolean).length} registered Pokémon`, 'success');
    if (!DEMO && sync.hasToken()) {
      app.pendingSyncToast = 'Imported changes saved to your Pokédex.';
      sync.save(app.ctx.game.id);
    }
  } catch (error) {
    toast(`Could not import: ${error.message}`);
  } finally {
    dom.importSave.value = '';
  }
}

/* ---------- wiring ---------- */

function bind() {
  document.addEventListener('error', onImageError, true);
  window.addEventListener('hashchange', route);

  // Shelf
  dom.shelf.addEventListener('click', event => {
    const button = event.target.closest('.cart-btn[data-game]');
    if (!button) return;
    const game = gameById(button.dataset.game);
    if (!game.enabled) { toast(`${game.name} is not available yet.`); return; }
    location.hash = game.id;
  });
  dom.shelfSearch.addEventListener('input', runShelfSearch);
  dom.shelfResults.addEventListener('click', event => {
    const chip = event.target.closest('[data-open-entry]');
    if (chip) pendingOpen = chip.dataset.openEntry;
  });
  $$('[data-shelf-mode]').forEach(button => button.addEventListener('click', () => {
    app.shelfLayout = button.dataset.shelfMode;
    store.set(KEYS.shelf, app.shelfLayout);
    swap(renderShelf);
    if (dom.shelfSearch.value) runShelfSearch();
  }));

  // Sidebar: the round button collapses it to an icon rail; the brand name goes back to the shelf
  const sidebarToggle = $$('[data-sidebar-toggle]')[0];
  const syncSidebar = () => {
    const root = document.documentElement;
    const collapsed = root.dataset.sidebar === 'collapsed'
      || (root.dataset.responsiveNarrow === 'true' && root.dataset.sidebarUserOpen !== 'true');
    const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    sidebarToggle?.setAttribute('aria-expanded', String(!collapsed));
    sidebarToggle?.setAttribute('aria-label', label);
    sidebarToggle?.setAttribute('title', label);
  };
  syncSidebar();
  sidebarToggle?.addEventListener('click', () => {
    const root = document.documentElement;
    const collapsed = root.dataset.sidebar === 'collapsed'
      || (root.dataset.responsiveNarrow === 'true' && root.dataset.sidebarUserOpen !== 'true');
    const nextCollapsed = !collapsed;
    if (root.dataset.responsiveNarrow === 'true') {
      root.dataset.sidebar = nextCollapsed ? 'collapsed' : 'expanded';
      if (nextCollapsed) delete root.dataset.sidebarUserOpen;
      else root.dataset.sidebarUserOpen = 'true';
    }
    else if (nextCollapsed) root.dataset.sidebar = 'collapsed';
    else delete root.dataset.sidebar;
    store.set(KEYS.sidebar, nextCollapsed ? 'collapsed' : 'expanded');
    syncSidebar();
  });

  syncRightSidebarToggle();
  $$('[data-right-sidebar-toggle]').forEach(rightSidebarToggle => rightSidebarToggle.addEventListener('click', () => {
    const root = document.documentElement;
    app.restoreRightSidebarAfterEntry = false;
    setRightSidebarCollapsed(root.dataset.rightSidebar !== 'collapsed', { persist: true });
  }));

  // Eject: back to the shelf
  $$('[data-eject]').forEach(link => link.addEventListener('click', event => {
    event.preventDefault();
    if (location.hash) location.hash = '';
    else route();
  }));

  // Collection
  dom.content.addEventListener('click', event => {
    if (event.target.closest('[data-retry]')) { const game = app.ctx?.game || parseHash()?.game; app.ctx = null; if (game) openGame(game, app.view); return; }
    const entry = event.target.closest('.slot[data-id], .row[data-id]');
    if (entry) activateEntry(entry.dataset.id);
  });
  dom.summary.addEventListener('click', event => {
    if (!event.target.closest('[data-expand-sidebar]')) return;
    if (wideQuery.matches) {
      renderAssist();
      setRightSidebarCollapsed(false, { persist: true });
    } else {
      renderAssist();
      openSheet('steps');
    }
  });
  dom.progressView.addEventListener('click', event => {
    const bar = event.target.closest('[data-goto-box]');
    if (!bar) return;
    const index = Number(bar.dataset.gotoBox);
    location.hash = hashFor(app.ctx.game, 'regional');
    requestAnimationFrame(() => setTimeout(() => gotoBox(index), 260));
  });
  dom.notesInput.addEventListener('input', () => {
    clearTimeout(notesTimer);
    dom.notesStatus.textContent = 'Saving…';
    notesTimer = setTimeout(() => {
      dom.notesStatus.textContent = store.set(KEYS.notes(app.ctx.game.id), dom.notesInput.value) ? 'Saved in this browser.' : 'This browser blocks saving notes.';
    }, 400);
  });

  // Search
  dom.search.addEventListener('input', renderResults);
  dom.search.addEventListener('focus', () => { if (dom.search.value.trim()) renderResults(); });
  dom.search.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      const first = dom.results.querySelector('[data-jump]');
      if (first && !dom.results.hidden) { event.preventDefault(); jumpTo(first.dataset.jump); }
    } else if (event.key === 'ArrowDown' && !dom.results.hidden) {
      event.preventDefault();
      dom.results.querySelector('.result-main')?.focus();
    }
  });
  dom.searchClear.addEventListener('click', () => { clearSearch(); dom.search.focus(); });
  dom.results.addEventListener('click', event => {
    const jump = event.target.closest('[data-jump]');
    if (jump) { jumpTo(jump.dataset.jump); return; }
    const main = event.target.closest('.result-main[data-id]');
    if (!main) return;
    if (app.draft) { toggleDraft(main.dataset.id); renderResults(); return; }
    closeResults();
    dom.search.blur();
    openEntry(main.dataset.id);
  });

  // Layout, Manage PC Box
  dom.boxBtn.addEventListener('click', () => setLayout('box'));
  dom.listBtn.addEventListener('click', () => setLayout('list'));
  dom.manageBtn.addEventListener('click', () => { closeSaveMenu(); if (app.draft) leaveManage(); else enterManage(); });
  dom.bulkCancel.addEventListener('click', leaveManage);
  dom.bulkSave.addEventListener('click', commitManage);

  // Top actions (present on both screens)
  $$('[data-theme-toggle]').forEach(button => button.addEventListener('click', () => {
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    store.set(KEYS.theme, next);
    swap(() => applyTheme(next));
  }));
  $$('[data-save-toggle]').forEach(button => button.addEventListener('click', () => {
    if (!dom.saveMenu.hidden && saveTrigger === button) closeSaveMenu(); else openSaveMenu(button);
  }));
  $$('[data-banner-close]').forEach(button => button.addEventListener('click', () => {
    store.set(KEYS.banner, app.registry?.announcement || '');
    $$('[data-banner]').forEach(banner => { banner.hidden = true; });
  }));
  dom.syncForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!app.ctx || sync.hasToken()) { if (!app.ctx) toast('Insert a game first, then activate your token.'); return; }
    if (!dom.token.value.trim()) { toast('Enter a GitHub token first.', 'error'); return; }
    app.pendingSyncToast = 'Pokédex synced successfully.';
    await sync.connect(dom.token.value, app.ctx.game.id, dom.saveRepo.value);
  });
  dom.syncChange.addEventListener('click', () => {
    if (app.draft) leaveManage();
    sync.disconnect(app.games.map(game => game.id));
    dom.token.focus();
  });
  $('exportSave').addEventListener('click', exportSave);
  $('copySave').addEventListener('click', copySave);
  dom.importSave.addEventListener('change', () => importSave(dom.importSave.files[0]));

  // Right column / sheet
  dom.assist.addEventListener('click', event => {
    if (event.target.closest('[data-close]')) { closeEntry({ restoreFocus: true }); return; }
    const retry = event.target.closest('[data-retry-entry]');
    if (retry) { openEntry(retry.dataset.retryEntry); return; }
    const suggestion = event.target.closest('[data-suggest]');
    if (suggestion) { closeSheet(); jumpTo(suggestion.dataset.suggest, { open: true }); }
  });
  dom.scrim.addEventListener('click', () => { if (app.selected) closeEntry({ restoreFocus: true }); else closeSheet(); });
  bindSheetDrag();
  wideQuery.addEventListener('change', event => {
    if (event.matches) {
      if (app.selected) revealRightSidebarForEntry();
      dom.scrim.classList.remove('is-on'); dom.side.classList.remove('is-open'); dom.main.inert = false;
    } else if (app.sheet) openSheet(app.sheet);
  });
  panelQuery.addEventListener('change', event => {
    const root = document.documentElement;
    if (event.matches) {
      delete root.dataset.responsiveNarrow;
      const savedRightSidebar = store.get(KEYS.rightSidebar);
      if (savedRightSidebar === 'collapsed' || savedRightSidebar === 'expanded') root.dataset.rightSidebar = savedRightSidebar;
      else delete root.dataset.rightSidebar;
    } else {
      root.dataset.responsiveNarrow = 'true';
      root.dataset.rightSidebar = 'collapsed';
    }
    syncSidebar();
    syncRightSidebarToggle();
  });

  // Dismissal
  document.addEventListener('click', event => {
    if (!event.target.closest('#saveMenu, [data-save-toggle], #manageBtn')) closeSaveMenu();
    if (!event.target.closest('.toolbar .search-bar')) closeResults();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!dom.results.hidden) { closeResults(); return; }
    if (!dom.saveMenu.hidden) { closeSaveMenu(); saveTrigger?.focus(); return; }
    if (app.selected) closeEntry({ restoreFocus: true });
    else if (app.sheet) closeSheet();
  });
  window.addEventListener('resize', () => { if (!dom.saveMenu.hidden) openSaveMenu(saveTrigger); });
}

let pendingOpen = null;

async function boot() {
  dom.newRepo.href = NEW_REPO_URL;
  applyTheme(root.dataset.theme === 'dark' ? 'dark' : 'light');
  bind();
  updateManageButton();

  const early = window.__jasperBoot;
  const [registry, species] = await Promise.all([
    (early?.registry || Promise.reject()).catch(() => fetchOk('data/games.json').then(r => r.json())),
    (early?.species || Promise.reject()).catch(() => fetchOk('data/species.json').then(r => r.json())).catch(() => ({ species: [] }))
  ]);
  app.registry = registry;
  app.games = (registry.games || []).filter(game => game && game.id && game.visible !== false);
  app.species = species.species || [];

  const announcement = registry.announcement || '';
  const dismissed = store.get(KEYS.banner) === announcement;
  $$('[data-banner]').forEach(banner => { banner.hidden = !announcement || dismissed; });
  $$('[data-banner-text]').forEach(node => { node.textContent = announcement; });

  if (!sync.hasToken() && !DEMO) renderSync({ state: 'none', label: 'Save Data', message: 'Enter a GitHub token to sync your progress.' });
  if (DEMO) renderSync({ state: 'demo' });

  // Chips in shelf search results carry an entry to open once the game loads.
  window.addEventListener('hashchange', () => {
    if (!pendingOpen) return;
    const id = pendingOpen;
    pendingOpen = null;
    const wait = () => (app.ctx?.byId.has(id) ? setTimeout(() => jumpTo(id, { open: true }), 300) : setTimeout(wait, 60));
    wait();
  });

  await route();
  idle(() => pokedex.retireOldCaches());
}

boot();

