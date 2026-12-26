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
import { makeWreck } from '../src/render/Objects.js';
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
