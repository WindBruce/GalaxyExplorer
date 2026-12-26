/**
 * Phase 1.2-1.4 behaviour tests: remaining skill bonuses, tech capabilities and
 * FTL jump charge (charging, arrival, cancellation refund, save safety).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAllData } from '../src/core/DataLoader.js';
import { GameState } from '../src/sim/GameState.js';
import { DEFAULT_LOADOUT } from '../src/sim/ShipSystem.js';
import { createGalaxy } from '../src/world/GalaxyGenerator.js';
import { MapState } from '../src/states/MapState.js';

const data = await loadAllData();
const galaxy = createGalaxy('phase1-seed', data.regions);

function fresh() {
  const state = new GameState(data);
  state.galaxy = galaxy;
  state.location.systemId = galaxy.homeSystemId;
  state.location.system = galaxy.getSystem(galaxy.homeSystemId);
  state.location.position = { x: 0, y: 0, z: 0 };
  state.ship.modules = { ...DEFAULT_LOADOUT };
  state.shipSystem.recompute();
  state.ship.fuel = state.ship.maxFuel;
  return state;
}

function nearestTarget(state) {
  return state.galaxy.systemsWithinLy(state.location.systemId, 1e9)
    .filter((e) => e.distanceLy > 1)
    .sort((a, b) => a.distanceLy - b.distanceLy)[0].system.id;
}

test('jump charge duration follows chargeTime and arrives only when full', () => {
  const slow = fresh();
  const fast = fresh();
  fast.ship.modules.ftl = 'ftl_t3'; // chargeTime 4 vs 6 on ftl_t1
  fast.shipSystem.recompute();
  fast.ship.fuel = fast.ship.maxFuel;
  assert.ok(fast.shipSystem.stats.chargeTime < slow.shipSystem.stats.chargeTime);

  const target = nearestTarget(slow);
  const fromId = slow.location.systemId;
  assert.equal(slow.ftl.beginJump(target).ok, true);
  assert.equal(fast.ftl.beginJump(target).ok, true);
  const reentrant = slow.ftl.beginJump(target);
  assert.equal(reentrant.ok, false, 're-entrant jump rejected while charging');
  assert.equal(reentrant.reasonKey, 'ftl.jumpCharging');

  const half = Math.min(fast.shipSystem.stats.chargeTime, slow.shipSystem.stats.chargeTime) / 2;
  slow.ftl.updateCharge(half);
  fast.ftl.updateCharge(half);
  assert.equal(slow.location.systemId, fromId, 'slow ship has not arrived halfway through charge');
  assert.equal(slow.ftl.jumping, true);

  const after = fast.ftl.updateCharge(slow.shipSystem.stats.chargeTime);
  assert.equal(after.done, true, 'fast drive finishes charging sooner');
  assert.equal(fast.location.systemId, target);
  assert.equal(fast.ftl.jumping, false);
});

test('MapState charges over time and Esc cancels with a fuel refund', () => {
  const state = fresh();
  state.shipSystem.stats.chargeTime = 2;
  const target = nearestTarget(state);
  const origin = state.location.systemId;
  const fuelBefore = state.ship.fuel;
  let changedTo = null;
  let notifications = 0;

  const game = {
    state,
    input: { justClicked: () => false, justPressed: () => false },
    scene: { add() {}, remove() {} },
    i18n: { t: (k, v) => `${k}:${v ? JSON.stringify(v) : ''}`, reason: (r) => r.reasonKey },
    ui: {
      notify: () => { notifications++; },
      hideGalacticMap() {}, updateGalacticMapSelection() {},
      hud: { hide() {}, show() {} },
      map: { updateJumpCharge() {} },
    },
    states: { change(name) { changedTo = name; map.exit(); } },
  };
  const map = new MapState(game);
  map.scene = { update() {}, unbind() {} };
  map.selectedId = target;

  assert.equal(map.jump(), true);
  assert.equal(map.jump(), false, 'cannot start a second jump while charging');
  map.update(0.5);
  assert.equal(state.location.systemId, origin, 'ship still at origin mid-charge');
  assert.equal(changedTo, null);

  // Now simulate Esc to cancel: MapState exits to space and refunds spent fuel.
  game.input.justPressed = (code) => code === 'Escape';
  map.update(0.1);
  assert.equal(changedTo, 'space');
  assert.equal(state.location.systemId, origin);
  assert.equal(state.ftl.jumping, false);
  assert.ok(Math.abs(state.ship.fuel - fuelBefore) < 1e-9, `fuel refunded on Esc cancel (${state.ship.fuel} vs ${fuelBefore})`);
  assert.ok(notifications >= 2, 'warnings surfaced for rejected re-entry and cancellation');

  // Full charge completes and switches back to space without refunding.
  game.input.justPressed = () => false;
  map.selectedId = target;
  assert.equal(map.jump(), true);
  for (let i = 0; i < 40; i++) {
    if (state.location.systemId !== origin) break;
    map.update(0.1);
  }
  assert.equal(state.location.systemId, target, 'jump arrives after full charge');
  assert.equal(changedTo, 'space');
  assert.ok(state.ship.fuel < fuelBefore, 'arrived jump keeps fuel spent');
});

test('charging state is transient and never serialised into saves', () => {
  const state = new GameState(data);
  state.newGame('phase1-save-seed', 'Saver');
  const target = nearestTarget(state);
  assert.equal(state.ftl.beginJump(target).ok, true);
  state.ftl.updateCharge(1.5);
  const save = JSON.parse(JSON.stringify(state.serialize()));
  assert.ok(!JSON.stringify(save).includes('"jumping":true'), 'save contains no in-progress jump flag');

  assert.equal(state.deserialize(save), true);
  assert.equal(state.ftl.jumping, false, 'loaded game has no active jump charge');
  assert.equal(state.ftl.jumpProgress, 0);
});

test('evidenceChance yields hypothesis evidence on failed translation without unlocking tech', () => {
  const state = fresh();
  state.player.skills.push('arc_cap'); // evidenceChance 0.4
  state.archaeology.analysisChance = () => 0; // force every translation to fail
  const def = [...state.archaeology.catalog].sort((a, b) => (b.supports?.length ?? 0) - (a.supports?.length ?? 0))[0];
  assert.ok((def.supports ?? []).length > 0, 'fixture artifact supports timeline events');

  let partialCount = 0;
  for (let i = 0; i < 40; i++) {
    const inst = state.archaeology.collect(def.id, 'sys', `site_${i}`);
    const res = state.archaeology.analyze(inst.uid);
    assert.equal(res.ok, true);
    assert.equal(res.success, false);
    assert.equal(res.techUnlocked, null, 'partial hypothesis never unlocks technology');
    if (res.hypothesis) {
      partialCount++;
      assert.ok(res.evidence.length > 0);
    }
  }
  assert.ok(partialCount > 0, 'evidenceChance produced partial evidence on failed analyses');

  const plain = fresh();
  plain.archaeology.analysisChance = () => 0;
  for (let i = 0; i < 10; i++) {
    const inst = plain.archaeology.collect(def.id, 'sys', `p_${i}`);
    assert.equal(plain.archaeology.analyze(inst.uid).hypothesis, false, 'no bonus means no hypothesis evidence');
  }
});

test('precisionDating boosts analysis chance and records precise ruin age bands', () => {
  const without = fresh();
  const withTech = fresh();
  withTech.tech.unlockFromArtifact('q_chrono');
  const def = withTech.archaeology.catalog.find((d) => d.tier >= 3) ?? withTech.archaeology.catalog[0];
  without.shipSystem.stats.analysis = 1; without.shipSystem.stats.translation = 1;
  withTech.shipSystem.stats.analysis = 1; withTech.shipSystem.stats.translation = 1;
  assert.ok(Math.abs((withTech.archaeology.analysisChance(def) - without.archaeology.analysisChance(def)) - 0.15) < 1e-9);

  let lastMeta = null;
  const origAdd = withTech.archive.add.bind(withTech.archive);
  withTech.archive.add = (kind, id, entry) => { lastMeta = entry.meta; return origAdd(kind, id, entry); };
  withTech.markScanned({ id: 'ruin_precise', name: 'Dated Ruin', ageGyr: 1.23456789, description: 'x' }, 'ruin');
  assert.equal(lastMeta.preciseAgeGyr, 1.234568);
  assert.deepEqual(lastMeta.ageBandGyr, [1.2326, 1.2366]);

  let baseMeta = null;
  const origAdd2 = without.archive.add.bind(without.archive);
  without.archive.add = (kind, id, entry) => { baseMeta = entry.meta; return origAdd2(kind, id, entry); };
  without.markScanned({ id: 'ruin_plain', name: 'Ruin', ageGyr: 1.23456789, description: 'x' }, 'ruin');
  assert.equal(baseMeta.preciseAgeGyr, undefined);
});

test('matterRelay pays fuel deficit in hull damage on arrival', () => {
  const state = fresh();
  state.tech.unlockFromArtifact('q_teleport');
  state.shipSystem.stats.jumpRange = 1e6;
  state.ship.fuel = 1;
  const target = nearestTarget(state);
  const hullBefore = state.ship.hull;
  const started = state.ftl.beginJump(target);
  assert.equal(started.ok, true, 'matter relay allows jump despite low fuel');
  assert.equal(started.matterRelay, true);
  assert.ok(started.fuelDeficit > 0);
  assert.equal(state.ship.fuel, 0, 'all available fuel consumed');
  state.ftl.updateCharge(100);
  assert.equal(state.location.systemId, target);
  assert.equal(state.ship.hull, Math.max(1, hullBefore - started.fuelDeficit));
});

test('probabilityWeapons grants 25% critical hits and skill overdrive boosts thrust', () => {
  const state = fresh();
  state.ship.modules.weapon = 'wpn_laser';
  state.shipSystem.recompute();
  state.tech.unlockFromArtifact('q_collapse');
  const foe = { id: 'crit_target', hp: 1e9, maxHp: 1e9, shield: 0, position: { x: 0, y: 0, z: -10 } };
  let crits = 0;
  for (let i = 0; i < 80; i++) {
    state.combat.hostiles = [foe];
    state.clock.stardate += 0.31;
    if (state.combat.playerFire(foe.id).crit) crits++;
  }
  assert.ok(crits > 5 && crits < 40, `roughly quarter of hits crit (${crits}/80)`);

  const skillCapId = Object.keys(data.skills).find((id) =>
    !id.startsWith('_') && (data.skills[id].effects?.capabilities ?? []).includes('overdrive'));
  const plain = fresh();
  plain.shipSystem.recompute();
  const baseThrust = plain.shipSystem.stats.thrust;
  plain.player.skills.push(skillCapId);
  plain.shipSystem.recompute();
  assert.ok(Math.abs(plain.shipSystem.stats.thrust - baseThrust * 1.15) < 1e-6, 'skill overdrive multiplies thrust');
});

test('gravityModelling, quantumScanning and xenotechIntegration apply their promised modifiers', () => {
  const plain = fresh();
  const mod = fresh();
  for (const id of ['spatial_curvature', 'q_entangle', 'civ_xenotech']) mod.tech.unlockFromArtifact(id);
  mod.ship.modules.ftl = 'ftl_ancient';
  plain.ship.modules.ftl = 'ftl_ancient';
  plain.shipSystem.recompute();
  mod.shipSystem.recompute();

  assert.ok(Math.abs(mod.shipSystem.stats.jumpEfficiency - plain.shipSystem.stats.jumpEfficiency * 1.25) < 1e-6);
  assert.ok(Math.abs(mod.shipSystem.stats.scanRange - plain.shipSystem.stats.scanRange * 3) < 1e-6);
  assert.ok(mod.shipSystem.stats.powerDraw < plain.shipSystem.stats.powerDraw, 'alien ftl_ancient draws less power with xenotech');
  assert.ok(mod.shipSystem.scanDuration() < plain.shipSystem.scanDuration(), 'quantum scanning speeds up scans');
});

test('trade capability improves market quotes and espionage compares discovered markets', () => {
  const plain = fresh();
  const trader = fresh();
  trader.tech.unlockFromArtifact('civ_trade');
  trader.tech.unlockFromArtifact('civ_espionage');
  const cid = plain.civs.all()[0].id;
  assert.ok(trader.resources.buyPrice('iron', 10, cid) < plain.resources.buyPrice('iron', 10, cid));
  assert.ok(trader.resources.sellPrice('iron', 10, cid) > plain.resources.sellPrice('iron', 10, cid));

  for (const c of trader.civs.all().slice(0, 3)) c.discovered = true;
  const rows = trader.resources.marketComparison(['iron']);
  assert.equal(rows[0].id, 'iron');
  assert.equal(rows[0].rows.length, trader.civs.discovered().length);
  assert.equal(rows[0].bestBuy.buy, Math.min(...rows[0].rows.map((r) => r.buy)));
});

test('xenobiology tech capability adds bonus XP on living worlds', () => {
  const plain = fresh();
  const bio = fresh();
  bio.tech.unlockFromArtifact('bio_suite');
  const measure = (s) => {
    let xp = 0;
    const orig = s.addXp.bind(s);
    s.addXp = (n) => { xp += n; return orig(n); };
    s.markScanned({ id: 'life_cap', name: 'Biosphere', life: true, type: 'terrestrial' }, 'planet');
    return xp;
  };
  assert.ok(measure(bio) > measure(plain));
});
