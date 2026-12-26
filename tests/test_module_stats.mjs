/**
 * Phase 1.1 behaviour tests: module derived stats and assists are consumed by
 * real ship, mining, scanning, combat and archaeology logic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadAllData } from '../src/core/DataLoader.js';
import { GameState } from '../src/sim/GameState.js';
import { DEFAULT_LOADOUT } from '../src/sim/ShipSystem.js';

const data = await loadAllData();

function fresh() {
  const state = new GameState(data);
  state.ship.modules = { ...DEFAULT_LOADOUT };
  state.shipSystem.recompute();
  return state;
}

function equip(state, slot, moduleId) {
  state.ship.modules[slot] = moduleId;
  state.shipSystem.recompute();
}

test('recharge restores both shields and hull and Game tick delegates to it', () => {
  const state = fresh();
  equip(state, 'armor', 'arm_t3'); // regen 1.2 -> hullRegen
  state.ship.shield = 10;
  state.ship.hull = 20;
  state.shipSystem.recharge(10);
  assert.equal(state.ship.shield, 10 + state.shipSystem.stats.shieldRegen * 10);
  assert.equal(state.ship.hull, 20 + state.shipSystem.stats.hullRegen * 10);
  assert.ok(state.shipSystem.stats.hullRegen > 0, 'arm_t3 regen produces hullRegen');

  const gameSrc = fs.readFileSync(new URL('../src/Game.js', import.meta.url), 'utf8');
  assert.ok(gameSrc.includes('this.state.shipSystem.recharge(dt)'), 'Game._tick calls shipSystem.recharge(dt)');
});

test('module *Assist stats multiply their parent derived stats', () => {
  const base = fresh();
  const baseMining = base.shipSystem.stats.miningYield;
  const baseDamage = base.shipSystem.stats.damage;
  const baseResearch = base.shipSystem.stats.research;
  const baseTranslation = base.shipSystem.stats.translation;
  const baseAnalysis = base.shipSystem.stats.analysis;
  const baseScanDuration = base.shipSystem.scanDuration();

  equip(base, 'drone', 'drone_t1'); // miningAssist 1.4, scanAssist 1.3
  assert.ok(Math.abs(base.shipSystem.stats.miningAssist - 1.4) < 1e-9);
  assert.ok(Math.abs(base.shipSystem.stats.miningYield - baseMining * 1.4) < 1e-9);
  assert.ok(base.shipSystem.scanDuration() < baseScanDuration, 'scanAssist shortens scan duration');

  equip(base, 'ai', 'ai_t2'); // combatAssist 1.3, researchAssist 1.6, translationAssist 1.5
  const reference = fresh();
  equip(reference, 'weapon', 'wpn_laser');
  equip(reference, 'drone', 'drone_t1');
  const refDamage = reference.shipSystem.stats.damage;
  equip(reference, 'ai', 'ai_t2');
  assert.ok(Math.abs(reference.shipSystem.stats.damage - refDamage * 1.3) < 1e-9, 'combatAssist multiplies damage');
  assert.ok(Math.abs(base.shipSystem.stats.research - baseResearch * 1.6) < 1e-6, 'researchAssist multiplies research');
  assert.ok(Math.abs(base.shipSystem.stats.translation - baseTranslation * 1.5) < 1e-6, 'translationAssist multiplies translation');

  equip(base, 'drone', 'drone_ancient'); // archAssist 2
  assert.ok(Math.abs(base.shipSystem.stats.analysis - baseAnalysis * 2) < 1e-6, 'archAssist multiplies analysis');
});

test('drones, miningRate and excavation drive mining cadence and surface yield', () => {
  const base = fresh();
  const baseInterval = base.shipSystem.miningInterval();
  equip(base, 'mining', 'min_t3');
  assert.ok(base.shipSystem.miningInterval() < baseInterval, 'higher miningRate shortens mining interval');

  const droneLess = fresh();
  equip(droneLess, 'drone', 'drone_t2'); // drones 6 -> boosts miningRate on top of base
  equip(droneLess, 'lifesupport', 'ls_t1');
  const withLs2 = fresh();
  equip(withLs2, 'drone', 'drone_t2');
  equip(withLs2, 'lifesupport', 'ls_t3'); // more crew -> more drones stat -> faster cadence
  assert.ok(withLs2.shipSystem.miningInterval() < droneLess.shipSystem.miningInterval());

  const arch1 = fresh();
  const arch3 = fresh();
  equip(arch3, 'archaeology', 'arch_t3'); // excavation 2.2 vs 1
  assert.ok(arch3.shipSystem.surfaceExtractInterval() < arch1.shipSystem.surfaceExtractInterval());
  assert.ok(arch3.shipSystem.surfaceYield() > arch1.shipSystem.surfaceYield());
});

test('engine burnEfficiency improves jump fuel economy and range', () => {
  const chem = fresh();
  const ion = fresh();
  equip(ion, 'engine', 'eng_ion'); // burnEfficiency 1.6 vs 1.0
  chem.ship.fuel = ion.ship.fuel = 50;
  assert.ok(ion.shipSystem.jumpFuelCost(500) < chem.shipSystem.jumpFuelCost(500));
  assert.ok(ion.shipSystem.maxJumpDistance() > chem.shipSystem.maxJumpDistance());
});

test('xenobiology and anomalySense grant one-time first-scan bonuses', () => {
  const lowLab = fresh();
  const highLab = fresh();
  equip(highLab, 'lab', 'lab_t2'); // xenobiology 2.8 vs 1

  const xpFor = (state, life) => {
    let xp = 0;
    const orig = state.addXp.bind(state);
    state.addXp = (n) => { xp += n; return orig(n); };
    const body = { id: `life_${life}`, name: 'Survey World', life, type: 'terrestrial' };
    state.markScanned(body, 'planet');
    const second = { xpBefore: state.player.xp, body };
    let repeatXp = 0;
    state.addXp = (n) => { repeatXp += n; return orig(n); };
    state.markScanned(second.body, 'planet');
    return { first: xp, repeat: repeatXp };
  };

  const low = xpFor(lowLab, true);
  const high = xpFor(highLab, true);
  assert.ok(high.first > low.first, 'xenobiology boosts first-scan XP on life-bearing worlds');
  assert.equal(low.repeat, 0, 're-scanning does not farm xenobiology XP');
  assert.equal(xpFor(lowLab, false).first, 40, 'lifeless worlds get standard scan XP');

  const scanLow = fresh();
  const scanHigh = fresh();
  equip(scanHigh, 'scanner', 'scan_t2'); // anomalySense 1.6 vs 1
  const anomalyResearch = (state) => {
    const before = state.research.points;
    const body = { id: 'anom_a', name: 'Anomaly', hazard: 0.2 };
    state.markScanned(body, 'anomaly');
    const first = state.research.points - before;
    state.markScanned(body, 'anomaly');
    return { first, total: state.research.points - before };
  };
  const lo = anomalyResearch(scanLow);
  const hi = anomalyResearch(scanHigh);
  assert.ok(hi.first > lo.first, 'anomalySense boosts anomaly scan research');
  assert.equal(hi.first, hi.total, 'anomaly bonus is only paid once');
});

test('AI stats aiAssist and automation feed analysis chance and research yield', () => {
  const state = fresh();
  const def = state.archaeology.catalog[0];
  state.shipSystem.stats.analysis = 1.2;
  state.shipSystem.stats.translation = 1;
  state.shipSystem.stats.aiAssist = 1;
  state.shipSystem.stats.automation = 1;
  const c0 = state.archaeology.analysisChance(def);
  state.shipSystem.stats.aiAssist = 2.5;
  const cAi = state.archaeology.analysisChance(def);
  state.shipSystem.stats.automation = 3;
  const cAuto = state.archaeology.analysisChance(def);
  assert.ok(cAi > c0, 'aiAssist increases analysis chance');
  assert.ok(cAuto > cAi, 'automation increases analysis chance');
});

test('batch artefact analysis requires an analytical AI and analyses all unanalysed items', () => {
  const state = fresh();
  for (let i = 0; i < 4; i++) {
    state.archaeology.collect(state.archaeology.catalog[i % state.archaeology.catalog.length].id, 'sys', `site${i}`);
  }
  assert.equal(state.archaeology.canBatchAnalyze(), false, 'Basic Ship Intelligence cannot batch analyse');
  const denied = state.archaeology.analyzeAll();
  assert.equal(denied.ok, false);
  assert.equal(denied.reasonKey, 'arch.batchRequiresAI');
  assert.equal(state.archaeology.analyzed.length, 0);

  equip(state, 'ai', 'ai_t2');
  assert.equal(state.archaeology.canBatchAnalyze(), true);
  const beforePoints = state.research.points;
  const res = state.archaeology.analyzeAll();
  assert.equal(res.ok, true);
  assert.equal(res.count, 4);
  assert.equal(state.archaeology.analyzed.length, 4);
  assert.equal(res.researchGain, res.results.reduce((sum, r) => sum + r.researchGain, 0));
  assert.equal(state.research.points - beforePoints, res.researchGain);

  const empty = state.archaeology.analyzeAll();
  assert.equal(empty.ok, false);
  assert.equal(empty.reasonKey, 'arch.nothingToAnalyse');
});

test('weaponRange prevents playerFire from hitting distant targets', () => {
  const state = fresh();
  equip(state, 'weapon', 'wpn_laser'); // weaponRange 900
  state.galaxy = { seed: 12345 };
  state.location.position = { x: 0, y: 0, z: 0 };
  const foe = { id: 'h_range', hp: 200, maxHp: 200, shield: 0, position: { x: 0, y: 0, z: -1400 } };
  state.combat.hostiles = [foe];
  const out = state.combat.playerFire(foe.id);
  assert.equal(out.ok, false);
  assert.equal(out.reasonKey, 'combat.outOfRange');
  assert.equal(foe.hp, 200, 'out-of-range target takes no damage');

  foe.position = { x: 0, y: 0, z: -500 };
  const near = state.combat.playerFire(foe.id);
  assert.equal(near.ok, true);
  assert.ok(foe.hp < 200, 'in-range target takes damage');
});
