/**
 * Phase 2 coverage: visible wrecks & salvage prompts, danger-driven encounters,
 * combat readability, map bookmarks/filters, JSON save export/import and
 * localised hypotheses / archive categories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../vendor/three.module.js';
import { loadAllData, loadI18nPacks } from '../src/core/DataLoader.js';
import { I18n } from '../src/core/I18n.js';
import { GameState } from '../src/sim/GameState.js';
import { makeWreck, makeHostileShip } from '../src/render/Objects.js';
import { Rng } from '../src/core/Random.js';
import { HUD } from '../src/ui/HUD.js';
import { GalaxyMapScene } from '../src/render/GalaxyMapScene.js';
import { GalacticMapUI } from '../src/ui/GalacticMapUI.js';
import { SaveSystem } from '../src/core/SaveSystem.js';
import { MainMenu } from '../src/ui/MainMenu.js';
import { Game } from '../src/Game.js';
import { SpaceState } from '../src/states/SpaceState.js';
import { installDom } from './helpers/dom.mjs';

const data = await loadAllData();
const packs = await loadI18nPacks();

function freshState(seed = 'phase2-seed') {
  const state = new GameState(data);
  state.newGame(seed, 'Phase Two');
  return state;
}

test('wreck factory builds debris with a glowing beacon', async (t) => {
  const dom = await installDom('<html><body></body></html>');
  if (!dom) return t.skip('jsdom unavailable');
  try {
    const mesh = makeWreck(42);
    assert.equal(mesh.userData.kind, 'wreck');
    assert.ok(mesh.children.length >= 4, 'hull chunks, core, ring and glow present');
    assert.ok(mesh.userData.ring, 'beacon ring present');
  } finally {
    dom.restore();
  }
});

test('SpaceState syncs wreck meshes with wrecks and shows a localised salvage prompt', async (t) => {
  const dom = await installDom('<html><body></body></html>');
  if (!dom) return t.skip('jsdom unavailable');
  try {
    const state = freshState();
    const i18n = new I18n().load(packs);
    i18n.locale = 'zh';
    let shown = null;
    const stub = {
      game: {
        state,
        ui: { hud: { setPrompt: (text) => { shown = text; } } },
      },
      scene: { root: new THREE.Group(), bodies: [] },
      wreckMeshes: new Map(),
      salvageTarget: null,
      time: 1,
      i18n,
      game_landing: null,
    };
    // Place a wreck near the player and a second one far away.
    state.combat.wrecks.push({ id: 'w_near', resource: 'iron', qty: 40, position: { x: 30, y: 0, z: 0 } });
    state.combat.wrecks.push({ id: 'w_far', resource: 'iron', qty: 25, position: { x: 900, y: 0, z: 0 } });
    const pos = { x: 0, y: 0, z: 0 };
    SpaceState.prototype._updateWrecks.call(stub, 0.016, pos);
    assert.equal(stub.wreckMeshes.size, 2, 'both wrecks have visible meshes');
    assert.equal(stub.salvageTarget.wreck.id, 'w_near');

    // Call the prompt body on a minimal body loop.
    const hudText = () => {
      SpaceState.prototype._updatePrompts.call(stub, pos);
      return shown;
    };
    const text = hudText();
    assert.match(text, /打捞/);
    assert.match(text, /×40/);
    assert.match(text, /30/);

    // Removing the near wreck removes its mesh and drops the prompt when out of range.
    state.combat.wrecks = state.combat.wrecks.filter((w) => w.id !== 'w_near');
    stub.game.ui.hud.setPrompt = (text) => { shown = text; };
    SpaceState.prototype._updateWrecks.call(stub, 0.016, pos);
    assert.equal(stub.wreckMeshes.size, 1, 'salvaged wreck mesh removed');
    assert.equal(stub.wreckMeshes.has('w_near'), false);
    SpaceState.prototype._updatePrompts.call(stub, pos);
    assert.equal(shown, null, 'no salvage prompt outside salvage range');
  } finally {
    dom.restore();
  }
});

test('danger, region hazard and reputation drive ambient encounter rates deterministically', () => {
  const highSys = { id: 'hi_sys', danger: 0.95, regionId: 'unknownRegions', ruins: [], civId: null };
  const lowSys = { id: 'lo_sys', danger: 0.1, regionId: 'orionSpur', ruins: [], civId: 'terranConcord', visited: true };

  function simulateEncounters(sys, seconds = 1800, context = {}) {
    const state = freshState('encounter-rate');
    let spawnedTotal = 0;
    for (let t = 0; t < seconds; t += 1) {
      const spawned = state.combat.updateEncounters(1, { system: sys, ...context });
      if (spawned) spawnedTotal += spawned.length;
      if (state.combat.inCombat) state.combat.clear();
    }
    return spawnedTotal;
  }

  const highCount = simulateEncounters(highSys);
  const lowCount = simulateEncounters(lowSys);
  assert.ok(highCount > 0, 'high danger produces encounters');
  assert.ok(highCount > lowCount * 1.8, `high danger (${highCount}) >> low danger (${lowCount})`);
  assert.equal(simulateEncounters(highSys), highCount, 'controlled-clock result is reproducible');

  // Grace period protects immediately after entering a system.
  const graceState = freshState('grace-test');
  for (let t = 0; t < graceState.combat.gracePeriod - 1; t++) {
    assert.equal(graceState.combat.updateEncounters(1, { system: highSys }), null);
  }
  assert.equal(graceState.combat.hostiles.length, 0, 'no encounters during post-jump grace');

  // Station safety bubble suppresses encounters indefinitely.
  const safeState = freshState('station-bubble');
  assert.ok(safeState.combat.encounterInterval(highSys, { nearStation: true }) === Infinity);
  assert.equal(simulateEncounters(highSys, 1800, { nearStation: true }), 0, 'no encounters inside station bubble');

  // Hostile local reputation raises encounter frequency.
  const hostileCiv = freshState('civ-hostile');
  const friendlyCiv = freshState('civ-friendly');
  const civId = lowSys.civId;
  hostileCiv.civs.get(civId).reputation = -0.8;
  friendlyCiv.civs.get(civId).reputation = 0.6;
  assert.ok(hostileCiv.combat.encounterInterval(lowSys) < friendlyCiv.combat.encounterInterval(lowSys));
});

test('zealot requires hostile Vherrathi standing and ancient requires unknown/ruin-dense space', () => {
  const state = freshState('archetype-gates');
  const civSpace = { id: 'civ', regionId: 'orionSpur', ruins: [], civId: 'vherrathi', danger: 0.3 };
  assert.equal(state.combat.encounterWeights(civSpace).zealot, 0, 'neutral standing never spawns zealots');
  assert.equal(state.combat.encounterWeights({ ...civSpace, regionId: 'unknownRegions' }).zealot, 0);
  state.civs.get('vherrathi').reputation = -0.5;
  assert.ok(state.combat.encounterWeights(civSpace).zealot > 0, 'hostile standing unlocks zealots');

  const sparse = { id: 's', regionId: 'orionSpur', ruins: [{}], danger: 0.5 };
  const dense = { id: 'd', regionId: 'orionSpur', ruins: [{}, {}], danger: 0.5 };
  assert.equal(state.combat.encounterWeights(sparse).ancient, 0);
  assert.ok(state.combat.encounterWeights(dense).ancient > 0, 'ruin-dense system allows ancient automatons');
  assert.ok(state.combat.encounterWeights({ ...sparse, regionId: 'unknownRegions' }).ancient > 0);

  const rng = new Rng(99);
  for (let i = 0; i < 100; i++) {
    const kind = state.combat.pickEncounterKind(sparse, rng);
    assert.ok(kind !== 'ancient', 'never picks gated ancient archetype');
  }
});

test('hostile fire spawns travelling projectiles that only damage the player on impact', () => {
  const state = freshState('projectile-combat');
  state.location.position = { x: 0, y: 0, z: 0 };
  state.combat.spawn(1, 'pirate');
  const foe = state.combat.hostiles[0];
  foe.position = { x: 0, y: 0, z: -420 };
  foe.approach = 100;
  foe.speed = 0;
  foe.fireCooldown = 0;

  let playerHits = 0;
  const off = state.bus.on('combat:playerHit', () => { playerHits++; });
  const shieldBefore = state.ship.shield;
  state.combat.update(1 / 60);
  assert.equal(state.combat.projectiles.length, 1, 'a bolt was fired');
  assert.equal(state.ship.shield, shieldBefore, 'firing itself does no instant damage');
  assert.equal(playerHits, 0);

  for (let i = 0; i < 200 && state.combat.projectiles.length; i++) state.combat.update(1 / 60);
  assert.equal(state.combat.projectiles.length, 0, 'bolt resolved');
  assert.equal(playerHits, 1, 'stationary player hit by projectile');
  assert.ok(state.ship.shield < shieldBefore, 'impact reduced shield');
  off();

  // Disengaged hostiles leave no active projectiles once cleared.
  state.combat.clear();
  assert.equal(state.combat.projectiles.length, 0);
});

test('hostile archetypes have distinct procedural models and HUD shows shield/hull bars', async (t) => {
  const dom = await installDom('index.html');
  if (!dom) return t.skip('jsdom unavailable');
  try {
    const models = ['pirate', 'drone', 'ancient', 'zealot'].map((k) => makeHostileShip(k));
    for (const m of models) {
      assert.equal(m.userData.kind, 'hostile');
      let meshCount = 0;
      m.traverse((o) => { if (o.isMesh) meshCount++; });
      assert.ok(meshCount >= 4, `${m.userData.archetype} has detailed geometry`);
    }
    const signatures = models.map((m) => m.children.map((c) => c.geometry?.type ?? c.type).join(','));
    assert.equal(new Set(signatures).size, 4, 'each archetype silhouette differs');

    const state = freshState('hud-target');
    const i18n = new I18n().load(packs);
    i18n.locale = 'en';
    const hud = new HUD({ i18n, state });
    hud.update({
      stardate: 1, hull: 100, maxHull: 100, shield: 80, maxShield: 100, fuel: 10, maxFuel: 10,
      cargoUsed: 0, cargoMax: 10, power: 10, powerDraw: 5,
      target: { name: 'Pirate Raider', label: '', distance: 420, hostile: true, hp: 45, maxHp: 90, shield: 15, maxShield: 30 },
    });
    assert.equal(document.getElementById('target-combat').classList.contains('hidden'), false);
    assert.equal(parseFloat(document.getElementById('target-hull-fill').style.width), 50);
    assert.equal(parseFloat(document.getElementById('target-shield-fill').style.width), 50);

    hud.update({
      stardate: 1, hull: 100, maxHull: 100, shield: 80, maxShield: 100, fuel: 10, maxFuel: 10,
      cargoUsed: 0, cargoMax: 10, power: 10, powerDraw: 5,
      target: { name: 'Acheron', label: 'Terrestrial', distance: 900, scanned: false },
    });
    assert.equal(document.getElementById('target-combat').classList.contains('hidden'), true);
  } finally {
    dom.restore();
  }
});

test('bookmarks persist in Galaxy saves and draw markers on the map', async (t) => {
  const dom = await installDom('<html><body><canvas id="c"></canvas></body></html>');
  if (!dom) return t.skip('jsdom unavailable');
  try {
    const state = freshState('bookmark-state');
    const ids = state.galaxy.allSystems().slice(0, 3).map((s) => s.id);
    assert.equal(state.galaxy.toggleBookmark(ids[0]), true);
    assert.equal(state.galaxy.toggleBookmark(ids[1]), true);
    assert.equal(state.galaxy.toggleBookmark(ids[0]), false);
    state.galaxy.toggleBookmark(ids[0]);
    assert.equal(state.galaxy.toggleBookmark('missing_system'), false);

    const serialized = JSON.parse(JSON.stringify(state.serialize()));
    assert.deepEqual(serialized.galaxy.bookmarks.sort(), [ids[0], ids[1]].sort());

    const loaded = freshState('other-seed');
    assert.equal(loaded.deserialize(serialized), true);
    assert.deepEqual([...loaded.galaxy.bookmarks].sort(), [ids[0], ids[1]].sort());

    const scene = new GalaxyMapScene(loaded).build();
    assert.equal(scene.bookmarks.size, 2, 'scene bookmarks reflect loaded galaxy');
    assert.equal(scene.root.getObjectByName(`bookmark:${ids[0]}`)?.userData.systemId, ids[0]);
    assert.ok(scene.toggleBookmark(ids[2]));
    assert.ok(loaded.galaxy.isBookmarked(ids[2]), 'scene bookmark writes through to Galaxy');
    assert.ok(scene.root.getObjectByName(`bookmark:${ids[2]}`), 'marker mesh added for new bookmark');
    scene.dispose();
  } finally {
    dom.restore();
  }
});

test('reopening the galactic map restores filter button highlight classes', async (t) => {
  const dom = await installDom('index.html');
  if (!dom) return t.skip('jsdom unavailable');
  try {
    const state = freshState('map-filter-state');
    const i18n = new I18n().load(packs);
    i18n.locale = 'en';
    const fakeGame = { state, i18n, ui: {} };
    const ui = new GalacticMapUI(fakeGame);
    const scene = {
      filter: { visited: true, jumpable: false, bookmarked: true, farsight: false },
      bookmarks: state.galaxy.bookmarks,
      setFilter(partial) { Object.assign(this.filter, partial); },
      toggleBookmark: () => false,
      focus() {},
    };
    const mapState = { selectedId: state.location.systemId, jump() {} };
    ui.show(scene, mapState);
    assert.equal(document.getElementById('map-filter-visited').classList.contains('primary'), true);
    assert.equal(document.getElementById('map-filter-bookmarked').classList.contains('primary'), true);
    assert.equal(document.getElementById('map-filter-jumpable').classList.contains('primary'), false);

    // Clicking toggles both the filter and the highlight, and stays in sync on reopen.
    document.getElementById('map-filter-visited').click();
    assert.equal(scene.filter.visited, false);
    assert.equal(document.getElementById('map-filter-visited').classList.contains('primary'), false);
    scene.setFilter({ jumpable: true });
    ui.show(scene, mapState);
    assert.equal(document.getElementById('map-filter-jumpable').classList.contains('primary'), true);
  } finally {
    dom.restore();
  }
});

test('SaveSystem JSON export/import round-trips and records lastLoadError on failure', async (t) => {
  const dom = await installDom('index.html');
  if (!dom) return t.skip('jsdom unavailable');
  try {
    const state = freshState('json-export');
    state.player.credits = 54321;
    state.galaxy.toggleBookmark(state.galaxy.allSystems()[5].id);
    const saves = new SaveSystem();
    const text = saves.exportJSON(state);
    assert.ok(text.includes('"credits": 54321'));
    const dl = saves.exportFile(state, 'test-save.json');
    assert.equal(dl.ok, true, 'browser download path works');

    const target = freshState('json-import-target');
    assert.equal(saves.importJSON(target, text).ok, true);
    assert.equal(target.player.credits, 54321);
    assert.equal(target.galaxy.bookmarks.size, 1);

    const badJson = saves.importJSON(target, '{not json');
    assert.equal(badJson.ok, false);
    assert.ok(target.lastLoadError, 'parse failure sets lastLoadError');

    const badVer = saves.importJSON(target, JSON.stringify({ ...JSON.parse(text), version: 999 }));
    assert.equal(badVer.ok, false);
    assert.equal(target.lastLoadError, badVer.reason, 'validation failure exposes lastLoadError');

    // Pause-menu Game methods and main-menu buttons surface failures and load valid files.
    const notifications = [];
    const gameStub = Object.assign(Object.create(Game.prototype), {
      state: target,
      save: saves,
      i18n: new I18n().load(packs),
      ui: {
        notify: (title, body, kind) => notifications.push({ title, body, kind }),
        menu: { hide() {}, show() {}, showSaves: MainMenu.prototype.showSaves },
        hud: { setSystem() {} },
      },
      states: { change() {} },
      _setPaused() {},
      tryLockPointer() { return true; },
    });
    gameStub.i18n.locale = 'zh';
    const okImport = await Game.prototype.importSaveFile.call(gameStub, { text: async () => text });
    assert.equal(okImport.ok, true, 'importSaveFile imports valid JSON file objects');

    const beforeCredits = target.player.credits;
    const badImport = await Game.prototype.importSaveFile.call(gameStub, { text: async () => '{"version":' });
    assert.equal(badImport.ok, false);
    assert.equal(target.player.credits, beforeCredits, 'failed import leaves current game untouched');
    assert.ok(target.lastLoadError.length > 0);

    // Main menu slot rows expose export + menu import shows lastLoadError on failure.
    saves.save('slot1', target);
    const menu = new MainMenu(gameStub);
    gameStub.ui.menu = menu;
    menu.showSaves();
    assert.ok(document.getElementById('menu-saves').querySelectorAll('.save-slot .s-actions button').length >= 3);
    gameStub.importSaveFile = (file) => Game.prototype.importSaveFile.call(gameStub, file);
    await document.getElementById('menu-import-file').onchange({ target: { files: [{ text: async () => 'nope' }], value: 'x' } });
    assert.ok(document.getElementById('menu-io-status').textContent.includes(target.lastLoadError));

    Game.prototype._bindPauseButtons.call(gameStub);
    await document.getElementById('pause-import-file').onchange({ target: { files: [{ text: async () => '{"broken"' }], value: 'x' } });
    const pauseStatus = document.getElementById('pause-io-status').textContent;
    assert.ok(pauseStatus.length > 0 && pauseStatus.includes(target.lastLoadError), `pause status shows lastLoadError: ${pauseStatus}`);
    document.getElementById('btn-pause-export').onclick();
    assert.ok(document.getElementById('pause-io-status').textContent.length > 0);
    saves.remove('slot1');
  } finally {
    dom.restore();
  }
});
