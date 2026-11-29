/*
 * Run with:  node --test tests/app.test.mjs
 *
 * These tests exercise the real modules and the real data files. They need
 * no browser and no network.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BOX_SIZE, changedIds, linkDexes, nationalEntries, nationalMaxFor, progressBy, damageTaken, migrateState, parseDex, pickPast, placeholderArt, progress,
  safeStorage, sameState, searchEntries, slug, spriteCandidates, toBoxes, typesForGeneration
} from '../js/core.js';
import { familyFor, pickEvolutionDetails } from '../js/pokedex.js';
import { NEW_REPO_URL, createSync, detectRepo, parseRepoName } from '../js/sync.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const exists = file => fs.existsSync(path.join(root, file));
const registry = JSON.parse(read('data/games.json'));
const enabledGames = registry.games.filter(game => game.enabled);
const dexOf = game => parseDex(read(`Pokedexes/${game.dex}`));

// Entries that are known to have no artwork yet. They show placeholder art.
const KNOWN_MISSING_SPRITES = new Set(['falinks']);

/* ---------- dataset ---------- */

test('parseDex reads table rows and builds stable ids', () => {
  const entries = parseDex([
    '# Heading',
    '| # | Pokémon (form if applicable) |',
    '|---|---|',
    '| #016 | Unfezant (Male) |',
    '| #16 | Unfezant (Female) |',
    '| #038 | Flabébé |',
    '| 203 | Type: Null |'
  ].join('\n'));
  assert.deepEqual(entries.map(entry => entry.id), ['016-unfezant-male', '016-unfezant-female', '038-flabebe', '203-type-null']);
  assert.deepEqual(entries[0], { id: '016-unfezant-male', num: '016', name: 'Unfezant (Male)', baseName: 'Unfezant', form: 'Male', speciesId: 'unfezant' });
  assert.equal(entries[2].form, '');
});

test('slug does not depend on the device language', () => {
  assert.equal(slug('MIMIKYU'), 'mimikyu');
  assert.equal(slug('Flabébé'), 'flabebe');
});

test('the registry is consistent with the files in the repo', () => {
  assert.ok(registry.games.some(game => game.id === registry.defaultGame && game.enabled), 'default game is enabled');
  assert.ok(enabledGames.length > 0);
  const ids = registry.games.map(game => game.id);
  assert.equal(new Set(ids).size, ids.length, 'game ids are unique');
  const saves = enabledGames.map(game => game.save);
  assert.equal(new Set(saves).size, saves.length, 'enabled games save to different files');
  for (const game of registry.games.filter(item => item.visible)) {
    assert.ok(exists(`Game Icons/${game.icon}`), `${game.id}: Game Icons/${game.icon} exists`);
  }
});

for (const game of enabledGames) {
  test(`${game.id}: dataset parses, ids are unique, boxes hold ${BOX_SIZE}`, () => {
    assert.ok(exists(`Pokedexes/${game.dex}`), `Pokedexes/${game.dex} exists`);
    const entries = dexOf(game);
    assert.ok(entries.length > 0);
    assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length, 'no duplicate entry ids');
    const boxes = toBoxes(entries);
    assert.equal(boxes.length, Math.ceil(entries.length / BOX_SIZE));
    assert.ok(boxes.every(box => box.items.length <= BOX_SIZE));
    assert.equal(boxes.reduce((n, box) => n + box.items.length, 0), entries.length);
  });

  test(`${game.id}: every entry resolves to a sprite on the first try`, () => {
    const misses = [];
    for (const entry of dexOf(game)) {
      const [first] = spriteCandidates(entry.baseName, entry.form);
      if (!exists(`Sprites/${first}.png`) && !KNOWN_MISSING_SPRITES.has(first)) misses.push(`${entry.name} -> Sprites/${first}.png`);
    }
    assert.deepEqual(misses, []);
  });

  test(`${game.id}: the committed save only uses known entry ids`, () => {
    if (!game.save || !exists(game.save)) return;
    const save = JSON.parse(read(game.save));
    assert.equal(save.gameId, game.id);
    const entries = dexOf(game);
    const kept = migrateState(entries, save.pokemon);
    assert.deepEqual(Object.keys(save.pokemon).filter(key => !(key in kept)), [], 'no orphaned keys');
  });
}

test('toBoxes always returns at least one box', () => {
  assert.equal(toBoxes([]).length, 1);
  assert.deepEqual(toBoxes([]).at(0).items, []);
});

test('every game has a shelf row and a console, and the shelf order is stable', () => {
  const platforms = new Set(['switch-2', 'switch', '3ds', 'ds', 'gba', 'gb']);
  for (const game of registry.games) {
    assert.ok(platforms.has(game.platform), `${game.id}: platform ${game.platform}`);
    assert.ok([1, 2, 3, 4].includes(game.shelf), `${game.id}: shelf row`);
  }
  const rows = registry.games.map(game => game.shelf);
  assert.deepEqual(rows, [...rows].sort((a, b) => a - b), 'games are listed row by row');
});

/* ---------- National Pokédex ---------- */

const species = JSON.parse(read('data/species.json')).species;

test('species list is the National Pokédex in order', () => {
  assert.equal(species.length, 1025);
  assert.equal(species[0], 'Bulbasaur');
  assert.equal(species[493], 'Victini');
  assert.equal(species[648], 'Genesect');
  assert.equal(nationalMaxFor({ generation: 5 }), 649);
  assert.equal(nationalMaxFor({ generation: 7 }), 809);
  assert.equal(nationalMaxFor({ generation: 5, nationalMax: 300 }), 300);
});

for (const game of enabledGames) {
  test(`${game.id}: every Regional species exists in its National Pokédex`, () => {
    const national = nationalEntries(species, Math.max(nationalMaxFor(game), 1025));
    const known = new Set(national.map(entry => entry.speciesId));
    const link = linkDexes(dexOf(game), national);
    const missing = dexOf(game).filter(entry => !link.related(entry.id).some(id => id.startsWith('nat-')) || !known.size);
    assert.deepEqual(missing.map(entry => entry.name), []);
  });
}

test('Regional and National are one collection', () => {
  const regional = parseDex('| #016 | Unfezant (Male) |\n| #016 | Unfezant (Female) |\n| #001 | Snivy |');
  const national = nationalEntries(species, 649);
  const link = linkDexes(regional, national);
  const state = { '016-unfezant-female': true };
  assert.equal(link.caught(state, 'nat-521-unfezant'), true, 'any registered form registers the species');
  assert.equal(link.caught(state, 'nat-495-snivy'), false);

  link.toggle(state, 'nat-495-snivy');
  assert.equal(state['001-snivy'], true, 'ticking National ticks the Regional entry');
  link.toggle(state, 'nat-521-unfezant');
  assert.equal(state['016-unfezant-female'], false, 'unticking a species unticks all its forms');
  assert.equal(state['016-unfezant-male'], false);
  link.toggle(state, 'nat-001-bulbasaur');
  assert.equal(state['nat-001-bulbasaur'], true, 'species outside the Regional Pokédex keep their own key');
  assert.equal(link.inRegional('nat-001-bulbasaur'), false);
  assert.deepEqual(link.related('016-unfezant-male').sort(), ['016-unfezant-female', '016-unfezant-male', 'nat-521-unfezant']);
  assert.deepEqual(progressBy(national.slice(0, 3), id => link.caught(state, id)), { done: 1, total: 3, remaining: 2, percent: 33 });
});

test('migrateState keeps National keys when given both dexes', () => {
  const regional = parseDex(read('Pokedexes/White2'));
  const national = nationalEntries(species, 649);
  const migrated = migrateState([...regional, ...national], { 'nat-001-bulbasaur': true, '001': true });
  assert.deepEqual(migrated, { 'nat-001-bulbasaur': true, '001-snivy': true });
});

/* ---------- state ---------- */

test('migrateState accepts every key shape older releases wrote', () => {
  const entries = parseDex(read('Pokedexes/White2'));
  const migrated = migrateState(entries, {
    '000': true,                 // dex number only
    '016-M': true,               // compact gender key
    '016-1': false,              // second entry sharing a number
    '104-Blue': true,            // number + form
    '159-Summer': true,
    '001-snivy': true,           // current id
    '999': true,                 // unknown: dropped
    '002': 'yes'                 // non-boolean: coerced to false
  });
  assert.deepEqual(migrated, {
    '000-victini': true,
    '016-unfezant-male': true,
    '016-unfezant-female': false,
    '104-basculin-blue': true,
    '159-deerling-summer': true,
    '001-snivy': true,
    '002-servine': false
  });
});

test('the legacy save.json still maps onto White 2', () => {
  const entries = parseDex(read('Pokedexes/White2'));
  const legacy = JSON.parse(read('save.json')).pokemon;
  const migrated = migrateState(entries, legacy);
  const valid = new Set(entries.map(entry => entry.id));
  assert.ok(Object.keys(migrated).length > 150);
  assert.ok(Object.keys(migrated).every(id => valid.has(id)));
});

test('progress, sameState and changedIds', () => {
  const entries = parseDex('| #001 | A |\n| #002 | B |\n| #003 | C |');
  assert.deepEqual(progress(entries, { '001-a': true, '002-b': false }), { done: 1, total: 3, remaining: 2, percent: 33 });
  assert.equal(sameState({ a: true, b: false }, { a: true }), true);
  assert.equal(sameState({ a: true }, { a: false }), false);
  assert.deepEqual(changedIds({ a: true, b: false, c: true }, { a: true, b: true }).sort(), ['b', 'c']);
});

test('safeStorage survives missing or failing storage', () => {
  const broken = safeStorage(null);
  assert.equal(broken.get('x'), null);
  assert.equal(broken.set('x', '1'), false);
  assert.deepEqual(broken.json('x', { fallback: true }), { fallback: true });
  broken.remove('x');
});

/* ---------- search and sprites ---------- */

test('search ranks exact number, then name prefix, then partial matches', () => {
  const entries = parseDex(read('Pokedexes/White2'));
  assert.equal(searchEntries(entries, '16')[0].num, '016');
  assert.equal(searchEntries(entries, '#016')[0].num, '016');
  assert.deepEqual(searchEntries(entries, 'unf').slice(0, 2).map(entry => entry.id), ['016-unfezant-male', '016-unfezant-female']);
  assert.equal(searchEntries(entries, 'flabebe').length, 0);
  assert.equal(searchEntries(parseDex('| #038 | Flabébé |'), 'flabebe').length, 1, 'accents are ignored');
  assert.deepEqual(searchEntries(entries, '   '), []);
  assert.ok(searchEntries(entries, 'a', 10).length <= 10);
});

test('spriteCandidates knows default forms, Alolan forms and aliases', () => {
  assert.deepEqual(spriteCandidates('Unfezant', 'Male'), ['unfezant']);
  assert.deepEqual(spriteCandidates('Unfezant', 'Female'), ['unfezant-female', 'unfezant']);
  assert.deepEqual(spriteCandidates('Vulpix', 'Alolan')[0], 'vulpix-alola');
  assert.deepEqual(spriteCandidates('Basculin', 'Blue')[0], 'basculin-blue-striped');
  assert.deepEqual(spriteCandidates('Oricorio', "Pa'u")[0], 'oricorio-pau');
  assert.deepEqual(spriteCandidates('Type: Null'), ['type-null']);
});

test('placeholderArt is deterministic and a valid data URI', () => {
  const art = placeholderArt('212-falinks');
  assert.equal(art, placeholderArt('212-falinks'));
  assert.notEqual(art, placeholderArt('001-snivy'));
  assert.match(decodeURIComponent(art), /^data:image\/svg\+xml,<svg [^>]*viewBox="0 0 68 56"/);
});

/* ---------- type matchups ---------- */

const types = names => names.map(name => ({ name }));
const NORMAL = { name: 'normal', damage_relations: { no_damage_from: types(['ghost']), half_damage_from: [], double_damage_from: types(['fighting']) } };
const FLYING = { name: 'flying', damage_relations: { no_damage_from: types(['ground']), half_damage_from: types(['fighting', 'bug', 'grass']), double_damage_from: types(['rock', 'electric', 'ice']) } };
const STEEL = {
  name: 'steel',
  damage_relations: { no_damage_from: types(['poison']), half_damage_from: types(['normal', 'grass', 'ice', 'flying', 'psychic', 'bug', 'rock', 'dragon', 'steel', 'fairy']), double_damage_from: types(['fire', 'fighting', 'ground']) },
  past_damage_relations: [{
    generation: { name: 'generation-v' },
    damage_relations: { no_damage_from: types(['poison']), half_damage_from: types(['normal', 'grass', 'ice', 'flying', 'psychic', 'bug', 'rock', 'ghost', 'dragon', 'dark', 'steel']), double_damage_from: types(['fire', 'fighting', 'ground']) }
  }]
};

test('damageTaken multiplies the defender\'s types (Normal/Flying)', () => {
  const groups = Object.fromEntries(damageTaken([NORMAL, FLYING], 5).map(group => [group.multiplier, group.types]));
  assert.deepEqual(groups[2], ['electric', 'ice', 'rock']);
  assert.deepEqual(groups[0.5], ['grass', 'bug']);
  assert.deepEqual(groups[0], ['ground', 'ghost']);
  assert.equal(Object.values(groups).flat().includes('fighting'), false, '2× and ½× cancel out to neutral');
});

test('damageTaken uses the rules of the game\'s generation', () => {
  const half = generation => damageTaken([STEEL], generation).find(group => group.multiplier === 0.5).types;
  assert.ok(half(5).includes('ghost') && half(5).includes('dark'), 'Steel resisted Ghost and Dark through generation 5');
  assert.ok(!half(6).includes('ghost') && half(6).includes('fairy'));
  assert.equal(typesForGeneration(5).includes('fairy'), false);
  assert.equal(typesForGeneration(6).includes('fairy'), true);
});

test('pickPast returns the earliest past rule that still applied', () => {
  const past = [{ generation: { name: 'generation-i' }, types: 'gen1' }, { generation: { name: 'generation-v' }, types: 'gen5' }];
  assert.equal(pickPast(past, 1, 'types'), 'gen1');
  assert.equal(pickPast(past, 4, 'types'), 'gen5');
  assert.equal(pickPast(past, 6, 'types'), null);
  assert.equal(pickPast(undefined, 5, 'types'), null);
});

/* ---------- Pokédex details ---------- */

test('pickEvolutionDetails keeps the method for this form and generation', () => {
  // Darumaka -> Darmanitan, as PokéAPI returns it.
  const darumaka = [
    { min_level: 35, item: null, region: null, required_pokemon_form: null, evolved_pokemon_form: null, version_group: { name: 'black-white' } },
    { min_level: null, item: { name: 'ice-stone' }, region: null, required_pokemon_form: { name: 'darumaka-galar' }, evolved_pokemon_form: { name: 'darmanitan-galar-standard' }, version_group: { name: 'sword-shield' } }
  ];
  assert.deepEqual(pickEvolutionDetails(darumaka, { form: '', generation: 5 }).map(d => d.min_level), [35]);
  assert.deepEqual(pickEvolutionDetails(darumaka, { form: 'galarian', generation: 8 }).map(d => d.item?.name), ['ice-stone']);

  // Eevee -> Leafeon: a rock per region, and a Leaf Stone from generation 8.
  const leafeon = [
    { location: { name: 'eterna-forest' }, version_group: { name: 'diamond-pearl' } },
    { location: { name: 'pinwheel-forest' }, version_group: { name: 'black-white' } },
    { location: { name: 'kalos-route-20' }, version_group: { name: 'x-y' } },
    { item: { name: 'leaf-stone' }, version_group: { name: 'sword-shield' } }
  ];
  assert.deepEqual(pickEvolutionDetails(leafeon, { generation: 5 }).map(d => d.location?.name), ['pinwheel-forest']);
  assert.equal(pickEvolutionDetails(leafeon, { generation: 0 }).length, 4, 'unknown generation keeps everything');
  assert.deepEqual(pickEvolutionDetails([{ min_level: 16 }], { generation: 5 }), [{ min_level: 16 }]);
  assert.deepEqual(pickEvolutionDetails(undefined), []);
});

test('familyFor maps a game to its generation and versions', () => {
  assert.equal(familyFor('pokemon-white-2').generation, 5);
  assert.ok(familyFor('pokemon-alpha-sapphire').versions.includes('alpha-sapphire'));
  assert.equal(familyFor('pokemon-legends-z-a'), null);
});

/* ---------- GitHub sync ---------- */

const memoryStorage = (seed = {}) => {
  const data = new Map(Object.entries(seed));
  return safeStorage({ getItem: key => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, String(value)), removeItem: key => data.delete(key) });
};
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const encodeSave = save => Buffer.from(JSON.stringify(save), 'utf8').toString('base64');

// The token owner and the repositories it can see. Repository lookups and
// /user are answered here; everything else goes to `responses`.
const REPO_LOOKUP = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/?]+)$/;
function syncHarness({ token = 'tkn', login = 'lingjasper', repos = { 'lingjasper/Jasper-Pokedex': { push: true } }, location = { hostname: 'localhost', pathname: '/' }, seed = {}, responses }) {
  const storage = memoryStorage({ ...(token ? { jasper_pokedex_github_token: token } : {}), ...seed });
  const calls = [];
  const statuses = [];
  const messages = [];
  let local = {};
  const sync = createSync({
    savePath: game => `saves/${game}.json`,
    entries: async () => parseDex('| #001 | Snivy |\n| #016 | Unfezant (Male) |'),
    getState: () => local,
    applyRemote: (game, state) => { local = state; },
    onStatus: status => { statuses.push(status.state); messages.push(status.message); }
  }, {
    storage,
    location,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, method: options.method || 'GET', headers: options.headers, body: options.body ? JSON.parse(options.body) : null });
      if (url === 'https://api.github.com/user') return reply(200, { login });
      const lookup = url.match(REPO_LOOKUP);
      if (lookup) {
        const found = Object.entries(repos).find(([full]) => full.toLowerCase() === `${lookup[1]}/${lookup[2]}`.toLowerCase());
        if (!found) return reply(404, { message: 'Not Found' });
        const [owner, name] = found[0].split('/');
        return reply(200, { name, owner: { login: owner }, default_branch: found[1].branch || 'main', permissions: { push: found[1].push } });
      }
      return responses(url, options);
    }
  });
  const contents = () => calls.filter(call => call.url.includes('/contents/'));
  return { sync, storage, calls, contents, statuses, messages, local: () => local, setLocal: value => { local = value; } };
}
const SHA = (game, repo = 'lingjasper/jasper-pokedex') => `jasper_pokedex_save_sha_${game}@${repo}`;

test('detectRepo follows GitHub Pages and falls back to the main repository', () => {
  assert.deepEqual(detectRepo({ hostname: 'someone.github.io', pathname: '/Jasper-Pokedex/index.html' }), { owner: 'someone', name: 'Jasper-Pokedex', branch: 'main' });
  assert.deepEqual(detectRepo({ hostname: 'localhost', pathname: '/' }), { owner: 'lingjasper', name: 'Jasper-Pokedex', branch: 'main' });
  assert.deepEqual(detectRepo({ hostname: 'someone.github.io', pathname: '/index.html' }).owner, 'lingjasper');
});

test('sync.load without a token does not call GitHub', async () => {
  const h = syncHarness({ token: '', responses: () => { throw new Error('no request expected'); } });
  assert.equal(await h.sync.load('pokemon-sun'), false);
  assert.deepEqual(h.statuses, ['none']);
  assert.equal(h.calls.length, 0);
});

test('sync.load migrates the remote save and remembers its SHA', async () => {
  const h = syncHarness({ responses: () => reply(200, { sha: 'abc', content: encodeSave({ pokemon: { '016-M': true, '001': false }, updatedAt: '2026-11-01T00:00:00.000Z' }) }) });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  assert.deepEqual(h.local(), { '016-unfezant-male': true, '001-snivy': false });
  assert.equal(h.storage.get(SHA('pokemon-sun')), 'abc');
  assert.equal(h.contents()[0].url, 'https://api.github.com/repos/lingjasper/Jasper-Pokedex/contents/saves/pokemon-sun.json?ref=main');
  assert.equal(h.contents()[0].headers.Authorization, 'Bearer tkn');
  assert.deepEqual(h.statuses, ['busy', 'ok']);
});

test('sync.save writes the documented payload with the loaded SHA', async () => {
  const h = syncHarness({ responses: (url, options) => (options.method === 'PUT' ? reply(200, { content: { sha: 'def' } }) : reply(200, { sha: 'abc', content: encodeSave({ pokemon: {} }) })) });
  await h.sync.load('pokemon-sun');
  h.setLocal({ '001-snivy': true });
  assert.equal(await h.sync.save('pokemon-sun'), true);
  const put = h.calls.at(-1);
  assert.equal(put.method, 'PUT');
  assert.equal(put.body.sha, 'abc');
  assert.equal(put.body.branch, 'main');
  assert.equal(put.body.message, 'Update pokemon-sun Pokedex progress');
  const saved = JSON.parse(Buffer.from(put.body.content, 'base64').toString('utf8'));
  assert.deepEqual(Object.keys(saved), ['version', 'gameId', 'updatedAt', 'pokemon']);
  assert.deepEqual(saved.pokemon, { '001-snivy': true });
  assert.equal(h.storage.get(SHA('pokemon-sun')), 'def');
});

test('a conflict keeps the stale SHA and the local state', async () => {
  const h = syncHarness({ responses: (url, options) => (options.method === 'PUT' ? reply(409, { message: 'conflict' }) : reply(200, { sha: 'abc', content: encodeSave({ pokemon: {} }) })) });
  await h.sync.load('pokemon-sun');
  h.setLocal({ '001-snivy': true });
  assert.equal(await h.sync.save('pokemon-sun'), false);
  assert.equal(h.statuses.at(-1), 'error');
  assert.equal(h.storage.get(SHA('pokemon-sun')), 'abc');
  assert.deepEqual(h.local(), { '001-snivy': true });
});

test('an invalid token is forgotten, local progress is not', async () => {
  const h = syncHarness({ responses: () => reply(401, { message: 'Bad credentials' }) });
  h.setLocal({ '001-snivy': true });
  assert.equal(await h.sync.load('pokemon-sun'), false);
  assert.equal(h.sync.hasToken(), false);
  assert.deepEqual(h.local(), { '001-snivy': true });
});

test('White 2 falls back to the legacy save.json and writes the per-game file', async () => {
  const h = syncHarness({
    responses: (url, options) => {
      if (options.method === 'PUT') return reply(200, { content: { sha: 'new' } });
      if (url.includes('/contents/save.json')) return reply(200, { sha: 'old', content: encodeSave({ pokemon: { '001': true } }) });
      return reply(404, { message: 'Not Found' });
    }
  });
  assert.equal(await h.sync.load('pokemon-white-2'), true);
  assert.deepEqual(h.local(), { '001-snivy': true });
  const put = h.calls.find(call => call.method === 'PUT');
  assert.ok(put.url.endsWith('/contents/saves/pokemon-white-2.json'));
  assert.equal(put.body.sha, undefined, 'the new file is created, not updated');
});

const emptySave = (url, options) => (options.method === 'PUT' ? reply(200, { content: { sha: 'def' } }) : reply(200, { sha: 'abc', content: encodeSave({ pokemon: {} }) }));

test("a user's own token saves to their own fork, not the original repository", async () => {
  const h = syncHarness({ login: 'vttc08', repos: { 'vttc08/Jasper-Pokedex': { push: true }, 'lingjasper/Jasper-Pokedex': { push: false } }, responses: emptySave });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  h.setLocal({ '001-snivy': true });
  assert.equal(await h.sync.save('pokemon-sun'), true);
  assert.ok(h.contents().length >= 2);
  for (const call of h.contents()) assert.ok(call.url.startsWith('https://api.github.com/repos/vttc08/Jasper-Pokedex/contents/'), call.url);
  assert.deepEqual(h.sync.repo, { owner: 'vttc08', name: 'Jasper-Pokedex', branch: 'main' });
  assert.equal(h.storage.get(SHA('pokemon-sun', 'vttc08/jasper-pokedex')), 'def');
});

test("a user's token wins over the GitHub Pages owner and uses the fork's default branch", async () => {
  const h = syncHarness({
    login: 'vttc08',
    location: { hostname: 'lingjasper.github.io', pathname: '/Jasper-Pokedex/' },
    repos: { 'vttc08/Jasper-Pokedex': { push: true, branch: 'trunk' }, 'lingjasper/Jasper-Pokedex': { push: false } },
    responses: emptySave
  });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  assert.equal(h.contents()[0].url, 'https://api.github.com/repos/vttc08/Jasper-Pokedex/contents/saves/pokemon-sun.json?ref=trunk');
});

test('a collaborator token without its own fork saves to the page repository', async () => {
  const h = syncHarness({ login: 'friend', repos: { 'lingjasper/Jasper-Pokedex': { push: true } }, responses: emptySave });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  assert.equal(h.sync.repo.owner, 'lingjasper');
});

test('a token that cannot write any candidate repository explains what to do and keeps the token', async () => {
  const h = syncHarness({ login: 'vttc08', repos: { 'lingjasper/Jasper-Pokedex': { push: false } }, responses: () => { throw new Error('no contents request expected'); } });
  assert.equal(await h.sync.load('pokemon-sun'), false);
  assert.equal(h.statuses.at(-1), 'error');
  assert.match(h.messages.at(-1), /No save repository found for vttc08\. Create a repository named pokedex-save/);
  assert.equal(h.sync.hasToken(), true);
  assert.equal(h.contents().length, 0);
  assert.equal(h.storage.get('jasper_pokedex_github_repo'), null);
});

test('the resolved repository is remembered and looked up only once', async () => {
  const h = syncHarness({ login: 'vttc08', repos: { 'vttc08/Jasper-Pokedex': { push: true } }, responses: emptySave });
  await Promise.all([h.sync.load('pokemon-sun'), h.sync.save('pokemon-moon')]);
  await h.sync.load('pokemon-sun');
  assert.equal(h.calls.filter(call => call.url.endsWith('/user')).length, 1);
  const { token: fingerprint, ...remembered } = JSON.parse(h.storage.get('jasper_pokedex_github_repo'));
  assert.deepEqual(remembered, { owner: 'vttc08', name: 'Jasper-Pokedex', branch: 'main', kind: 'site', marker: false, empty: false });
  assert.ok(fingerprint && fingerprint !== 'tkn', 'the token itself is not stored twice');
});

test('changing the token resolves the repository again', async () => {
  const h = syncHarness({ seed: { jasper_pokedex_github_repo: JSON.stringify({ owner: 'lingjasper', name: 'Jasper-Pokedex', branch: 'main' }) }, login: 'vttc08', repos: { 'vttc08/Jasper-Pokedex': { push: true } }, responses: emptySave });
  assert.equal(await h.sync.connect('new-token', 'pokemon-sun'), true);
  assert.equal(h.sync.repo.owner, 'vttc08');
  h.sync.disconnect(['pokemon-sun']);
  assert.equal(h.storage.get('jasper_pokedex_github_repo'), null);
  assert.equal(h.storage.get(SHA('pokemon-sun', 'vttc08/jasper-pokedex')), null);
});

test('a repository remembered for another token is not reused', async () => {
  // Another tab stored a repository for a different token.
  const h = syncHarness({ seed: { jasper_pokedex_github_repo: JSON.stringify({ owner: 'lingjasper', name: 'Jasper-Pokedex', branch: 'main', token: 'someone-else' }) }, login: 'vttc08', repos: { 'vttc08/Jasper-Pokedex': { push: true } }, responses: emptySave });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  assert.equal(h.sync.repo.owner, 'vttc08');
});

test("a fork's GitHub Pages site never falls back to the original repository", async () => {
  const h = syncHarness({
    login: 'friend',
    location: { hostname: 'forker.github.io', pathname: '/Jasper-Pokedex/' },
    repos: { 'lingjasper/Jasper-Pokedex': { push: true } },
    responses: () => { throw new Error('no contents request expected'); }
  });
  assert.equal(await h.sync.load('pokemon-sun'), false);
  assert.equal(h.calls.some(call => call.url.includes('/repos/lingjasper/')), false);
});

test('the default branch is URL-encoded on reads', async () => {
  const h = syncHarness({ login: 'vttc08', repos: { 'vttc08/Jasper-Pokedex': { push: true, branch: 'release#2' } }, responses: emptySave });
  await h.sync.load('pokemon-sun');
  assert.ok(h.contents()[0].url.endsWith('?ref=release%232'));
});

test('a 401 from a replaced token does not clear the new token', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = syncHarness({
    token: 'old', login: 'vttc08', repos: { 'vttc08/Jasper-Pokedex': { push: true } },
    responses: async (url, options) => (options.headers.Authorization === 'Bearer old' ? (await gate, reply(401, { message: 'Bad credentials' })) : emptySave(url, options))
  });
  const stale = h.sync.load('pokemon-sun');
  await new Promise(resolve => setTimeout(resolve, 0));
  h.storage.set('jasper_pokedex_github_token', 'new');   // e.g. another tab
  release();
  assert.equal(await stale, false);
  assert.equal(h.sync.hasToken(), true);
});

/* ---------- shell ---------- */

test('index.html only references files and icons that exist', () => {
  const html = read('index.html');
  const sources = [...html.matchAll(/(?:src|href)="([^"#:]+)"/g)].map(match => match[1]);
  assert.ok(sources.includes('app.css') && sources.includes('js/app.js'));
  for (const file of sources) assert.ok(exists(file), `${file} exists`);

  const symbols = new Set([...html.matchAll(/<symbol id="([^"]+)"/g)].map(match => match[1]));
  const used = [...(html + read('js/app.js')).matchAll(/#(i-[a-z-]+)/g)].map(match => match[1]);
  for (const id of used) assert.ok(symbols.has(id), `icon ${id} is defined`);

  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'element ids are unique');
  for (const id of [...read('js/app.js').matchAll(/(?<!\$)\$\('([^']+)'\)/g)].map(match => match[1])) {
    assert.ok(ids.includes(id), `#${id} exists in index.html`);
  }
});

/* ---------- data repositories ---------- */

const MARKER = Buffer.from(JSON.stringify({ app: 'jasper-pokedex', version: 1 }), 'utf8').toString('base64');
const DATA = 'https://api.github.com/repos/vttc08/pokedex-save/contents/';
// A fake repository: `files` maps path -> base64 content; `empty` means no commits yet.
function dataRepo(files = {}, { empty = false } = {}) {
  const puts = [];
  const responses = (url, options) => {
    const path = decodeURIComponent(url.split('/contents/')[1].split('?')[0]);
    if (options.method === 'PUT') {
      const body = JSON.parse(options.body);
      puts.push({ path, body });
      files[path] = body.content;
      return reply(200, { content: { sha: `sha-${puts.length}` } });
    }
    if (path === '') {
      const names = Object.keys(files).map(file => file.split('/')[0]);
      return empty && !names.length ? reply(404, { message: 'This repository is empty.' }) : reply(200, [...new Set(names)].map(name => ({ name })));
    }
    return path in files ? reply(200, { sha: 'abc', content: files[path] }) : reply(404, { message: 'Not Found' });
  };
  return { responses, puts, files };
}

test('parseRepoName accepts owner/name and GitHub URLs only', () => {
  assert.deepEqual(parseRepoName(' vttc08/pokedex-save '), { owner: 'vttc08', name: 'pokedex-save' });
  assert.deepEqual(parseRepoName('https://github.com/vttc08/my.saves.git'), { owner: 'vttc08', name: 'my.saves' });
  for (const bad of ['', 'pokedex-save', 'a/b/c', 'a b/c', '../x/y']) assert.equal(parseRepoName(bad), null, bad);
  assert.match(NEW_REPO_URL, /^https:\/\/github\.com\/new\?name=pokedex-save&visibility=private/);
});

test('a token owner with a pokedex-save repository saves there, not to a fork', async () => {
  const repo = dataRepo({ 'pokedex-save.json': MARKER });
  const h = syncHarness({ login: 'vttc08', repos: { 'vttc08/pokedex-save': { push: true }, 'vttc08/Jasper-Pokedex': { push: true }, 'lingjasper/Jasper-Pokedex': { push: false } }, responses: repo.responses });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  h.setLocal({ '001-snivy': true });
  assert.equal(await h.sync.save('pokemon-sun'), true);
  assert.deepEqual(h.sync.repo, { owner: 'vttc08', name: 'pokedex-save', branch: 'main' });
  assert.equal(h.sync.repoKind, 'data');
  for (const call of h.contents()) assert.ok(call.url.startsWith(DATA), call.url);
  assert.deepEqual(repo.puts.map(put => put.path), ['saves/pokemon-sun.json'], 'the marker is already there, only the save is written');
  assert.equal(h.storage.get(SHA('pokemon-sun', 'vttc08/pokedex-save')), 'sha-1');
});

test('the first save into an empty repository writes the marker, then the save', async () => {
  const repo = dataRepo({}, { empty: true });
  const h = syncHarness({ login: 'vttc08', repos: { 'vttc08/pokedex-save': { push: true } }, responses: repo.responses });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  assert.equal(repo.puts.length, 0, 'loading never writes');
  h.setLocal({ '001-snivy': true });
  assert.equal(await h.sync.save('pokemon-sun'), true);
  assert.deepEqual(repo.puts.map(put => put.path), ['pokedex-save.json', 'saves/pokemon-sun.json']);
  const marker = JSON.parse(Buffer.from(repo.puts[0].body.content, 'base64').toString('utf8'));
  assert.equal(marker.app, 'jasper-pokedex');
  assert.equal(marker.version, 1);
  assert.equal(repo.puts[0].body.branch, undefined, 'no branch is named before the first commit');
  assert.equal(repo.puts[1].body.branch, 'main');
  assert.equal(await h.sync.save('pokemon-sun'), true);
  assert.equal(repo.puts.filter(put => put.path === 'pokedex-save.json').length, 1, 'the marker is written once');
});

test('a repository with only a README is adopted as a save repository', async () => {
  const repo = dataRepo({ 'README.md': 'eA==' });
  const h = syncHarness({ login: 'vttc08', repos: { 'vttc08/pokedex-save': { push: true } }, responses: repo.responses });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  h.setLocal({});
  assert.equal(await h.sync.save('pokemon-sun'), true);
  assert.equal(repo.puts[0].path, 'pokedex-save.json');
  assert.equal(repo.puts[0].body.branch, 'main');
});

test('an unrelated repository that happens to be named pokedex-save is never written to', async () => {
  for (const files of [{ 'src/main.py': 'eA==', 'README.md': 'eA==' }, { 'pokedex-save.json': Buffer.from('{"app":"something-else"}').toString('base64') }]) {
    const repo = dataRepo(files);
    const h = syncHarness({ login: 'vttc08', repos: { 'vttc08/pokedex-save': { push: true }, 'vttc08/Jasper-Pokedex': { push: true } }, responses: repo.responses });
    assert.equal(await h.sync.load('pokemon-sun'), false);
    assert.match(h.messages.at(-1), /vttc08\/pokedex-save exists but is not a Pokédex save repository/);
    assert.equal(await h.sync.save('pokemon-sun'), false);
    assert.equal(repo.puts.length, 0);
    assert.equal(h.sync.hasToken(), true);
  }
});

test('a repository typed into Save Data wins, and a wrong one does not fall back', async () => {
  const repo = dataRepo({}, { empty: true });
  const h = syncHarness({ token: '', login: 'vttc08', repos: { 'vttc08/dex-data': { push: true }, 'vttc08/pokedex-save': { push: true }, 'vttc08/Jasper-Pokedex': { push: true } }, responses: repo.responses });
  assert.equal(await h.sync.connect('tkn', 'pokemon-sun', 'https://github.com/vttc08/dex-data'), true);
  assert.deepEqual(h.sync.repo, { owner: 'vttc08', name: 'dex-data', branch: 'main' });
  assert.equal(h.sync.chosenRepo, 'vttc08/dex-data');

  h.sync.disconnect(['pokemon-sun']);
  assert.equal(h.sync.chosenRepo, 'vttc08/dex-data', 'the choice survives Change Token');
  assert.equal(await h.sync.connect('tkn', 'pokemon-sun', 'vttc08/typo'), false);
  assert.match(h.messages.at(-1), /cannot save to vttc08\/typo/);
  assert.equal(repo.puts.length, 0);

  assert.equal(await h.sync.connect('tkn', 'pokemon-sun', 'not a repo'), false);
  assert.match(h.messages.at(-1), /owner\/name/);

  assert.equal(await h.sync.connect('tkn', 'pokemon-sun', ''), true, 'clearing the field returns to pokedex-save');
  assert.deepEqual(h.sync.repo, { owner: 'vttc08', name: 'pokedex-save', branch: 'main' });
});

test('without a pokedex-save repository, an existing fork keeps working and is reported as shared with site code', async () => {
  const h = syncHarness({ login: 'vttc08', repos: { 'vttc08/Jasper-Pokedex': { push: true } }, responses: emptySave });
  assert.equal(await h.sync.load('pokemon-sun'), true);
  assert.equal(h.sync.repoKind, 'site');
  h.setLocal({});
  assert.equal(await h.sync.save('pokemon-sun'), true);
  assert.ok(h.contents().every(call => !call.url.includes('pokedex-save.json')), 'no marker is written into a code repository');
});

test('CI does not run for save commits, and visitors are not shown committed saves', () => {
  assert.match(read('.github/workflows/ci.yml'), /paths-ignore: \["saves\/\*\*", "save\.json", "pokedex-save\.json"\]/);
  assert.match(read('js/app.js'), /const useSnapshot = !stored && DEMO;/);
});

test('a chosen repository that already holds other files gets no marker and is reported as shared', async () => {
  const repo = dataRepo({ 'index.html': 'eA==', 'js': 'eA==' });
  const h = syncHarness({ token: '', login: 'vttc08', repos: { 'vttc08/Jasper-Pokedex': { push: true } }, responses: repo.responses });
  assert.equal(await h.sync.connect('tkn', 'pokemon-sun', 'vttc08/Jasper-Pokedex'), true);
  assert.equal(h.sync.repoKind, 'site');
  h.setLocal({});
  assert.equal(await h.sync.save('pokemon-sun'), true);
  assert.deepEqual(repo.puts.map(put => put.path), ['saves/pokemon-sun.json']);
});

test('the save repository is only reported once it has been resolved', async () => {
  const repo = dataRepo({ 'pokedex-save.json': MARKER });
  let resolvedWhileBusy = null;
  const h = syncHarness({ token: '', login: 'vttc08', repos: { 'vttc08/pokedex-save': { push: true } }, responses: repo.responses });
  assert.equal(h.sync.resolved, false);
  const pending = h.sync.connect('tkn', 'pokemon-sun');
  resolvedWhileBusy = h.sync.resolved;
  assert.equal(await pending, true);
  assert.equal(resolvedWhileBusy, false, 'not resolved while the lookup is in flight');
  assert.equal(h.sync.resolved, true);
});
