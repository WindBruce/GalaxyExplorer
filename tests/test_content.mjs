/**
 * Static consistency tests: catch broken imports, missing data references,
 * dangling dialogue nodes and missing DOM ids before they become runtime
 * errors in the browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAllData } from '../src/core/DataLoader.js';
import { GameState } from '../src/sim/GameState.js';
import { DEFAULT_LOADOUT } from '../src/sim/ShipSystem.js';
import { createGalaxy } from '../src/world/GalaxyGenerator.js';
import { Modals } from '../src/ui/Modals.js';
import { farsightFilterAvailable } from '../src/render/GalaxyMapScene.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const srcFiles = walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js'));
const dataFiles = walk(path.join(ROOT, 'data')).filter((f) => f.endsWith('.json'));
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

test('every relative import in src resolves to a real file', () => {
  const missing = [];
  for (const file of srcFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const re = /from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(text))) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (!fs.existsSync(target)) missing.push(`${path.relative(ROOT, file)} -> ${m[1]}`);
    }
  }
  assert.deepEqual(missing, [], `unresolved imports: ${missing.join(', ')}`);
});

test('every DOM id referenced by JS exists in index.html', () => {
  const referenced = new Set();
  for (const file of srcFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const re = /getElementById\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(text))) referenced.add(m[1]);
  }
  const declared = new Set();
  const re2 = /id="([^"]+)"/g;
  let m;
  while ((m = re2.exec(html))) declared.add(m[1]);
  const missing = [...referenced].filter((id) => !declared.has(id));
  assert.deepEqual(missing, [], `missing DOM ids: ${missing.join(', ')}`);
});

test('data packs are valid JSON with the expected top-level shapes', () => {
  const json = {};
  for (const f of dataFiles) {
    const name = path.basename(f, '.json');
    json[name] = JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  assert.ok(Array.isArray(json.regions.regions));
  assert.ok(json.resources.iron && json.resources.credits);
  assert.ok(json.technologies.energy_cell);
  assert.ok(json.skills.exp_core1);
  assert.ok(json.shipModules.engine && json.shipModules.ftl);
  assert.ok(json.civilizations.templates.length >= 4);
  assert.ok(json.civilizations.extinct.length >= 4);
  assert.ok(json.artifacts.artifacts.length >= 20);
  assert.ok(json.quests.quests.length >= 8);
  assert.ok(json.events.events.length >= 10);
  assert.ok(json.timeline.events.length >= 6);
  assert.ok(json.hostiles.hostiles.pirate && json.hostiles.hostiles.zealot);
});

test('technology prerequisites and artifact tags are consistent', () => {
  const technologies = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/technologies.json'), 'utf8'));
  const modules = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/shipModules.json'), 'utf8'));
  const moduleIds = new Set(Object.values(modules).flat().map((m) => m.id));
  for (const [id, tech] of Object.entries(technologies)) {
    for (const req of tech.requires ?? []) {
      assert.ok(technologies[req], `${id} requires unknown tech ${req}`);
    }
    for (const mod of tech.unlocks?.modules ?? []) {
      assert.ok(moduleIds.has(mod), `${id} unlocks unknown module ${mod}`);
    }
    if (tech.requiresArtifact) {
      const tag = tech.requiresArtifact;
      // Some artifact must carry this tag, otherwise the tech is unobtainable.
      // (memory_trace is a special "evidence" tag consumed by sci_mnemo.)
      assert.ok(typeof tag === 'string' && tag.length > 2, `${id} has a bad artifact tag`);
    }
  }
});

test('every artifact techTag maps to exactly one artifact-gated technology', () => {
  const { artifacts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/artifacts.json'), 'utf8'));
  const technologies = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/technologies.json'), 'utf8'));
  const tags = new Set(Object.values(technologies).map((t) => t.requiresArtifact).filter(Boolean));
  for (const a of artifacts) {
    if (!a.techTag) continue;
    assert.ok(tags.has(a.techTag), `artifact ${a.id} has techTag ${a.techTag} with no matching technology`);
  }
  // Every artifact-gated tech must be reachable from at least one artifact.
  const artifactTags = new Set(artifacts.map((a) => a.techTag).filter(Boolean));
  for (const tag of tags) {
    if (tag === 'memory_trace') continue;
    assert.ok(artifactTags.has(tag), `technology tag ${tag} is not carried by any artifact`);
  }
});

test('artifacts only reference timeline events that exist', () => {
  const { artifacts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/artifacts.json'), 'utf8'));
  const timeline = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/timeline.json'), 'utf8'));
  const eventIds = new Set(timeline.events.map((e) => e.id));
  for (const a of artifacts) {
    for (const ev of a.supports ?? []) {
      assert.ok(eventIds.has(ev), `artifact ${a.id} supports unknown event ${ev}`);
    }
  }
  for (const stage of timeline.mystery.stages) {
    for (const ev of stage.requiresEvents ?? []) {
      assert.ok(eventIds.has(ev), `mystery stage ${stage.id} requires unknown event ${ev}`);
    }
  }
});

test('dialogue trees have no dangling node references', () => {
  const { templates } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/civilizations.json'), 'utf8'));
  for (const civ of templates) {
    const nodes = Object.keys(civ.dialogue);
    for (const [nodeId, node] of Object.entries(civ.dialogue)) {
      for (const opt of node.options ?? []) {
        assert.ok(opt.next === 'END' || nodes.includes(opt.next), `${civ.id}:${nodeId} -> ${opt.next} missing`);
        assert.ok(typeof opt.text === 'string' && opt.text.length > 0, `${civ.id}:${nodeId} has an empty option`);
      }
    }
  }
});

test('quest chains and reward references are consistent', () => {
  const { quests } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/quests.json'), 'utf8'));
  const ids = new Set(quests.map((q) => q.id));
  const resources = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/resources.json'), 'utf8'));
  const technologies = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/technologies.json'), 'utf8'));
  const civilizations = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/civilizations.json'), 'utf8'));
  const civIds = new Set(civilizations.templates.map((c) => c.id));
  for (const q of quests) {
    if (q.rewards?.unlockQuest) {
      assert.ok(ids.has(q.rewards.unlockQuest), `${q.id} unlocks unknown quest ${q.rewards.unlockQuest}`);
    }
    for (const [res] of Object.entries(q.rewards?.resources ?? {})) {
      assert.ok(resources[res], `${q.id} rewards unknown resource ${res}`);
    }
    const targetGroups = new Map();
    for (const o of q.objectives) {
      if (o.targetGroup && o.type !== 'travelTo') {
        const anchor = targetGroups.get(o.targetGroup);
        assert.ok(anchor, `${q.id} uses target group ${o.targetGroup} before a travel anchor`);
        if (o.target === 'anyRuin') assert.ok(anchor.hasRuin, `${q.id} needs a ruin in target group ${o.targetGroup}`);
        if (o.target === 'anyRuinPlanet') assert.ok(anchor.hasLandableRuin, `${q.id} needs a landable ruin in target group ${o.targetGroup}`);
      }
      if (o.type === 'travelTo' && o.targetGroup) targetGroups.set(o.targetGroup, o);
      if (o.hasLandableRuin) assert.equal(o.type, 'travelTo', `${q.id} can only require a landable ruin on travel targets`);
      if (o.type === 'researchTech') assert.ok(technologies[o.target], `${q.id} requires unknown tech ${o.target}`);
      if (o.type === 'collectResource') assert.ok(resources[o.resource], `${q.id} requires unknown resource ${o.resource}`);
      if (o.type === 'returnTo' || o.type === 'talkTo') assert.ok(civIds.has(o.civ), `${q.id} references unknown civ ${o.civ}`);
    }
  }
  // At least one quest chain reaches the finale.
  const finale = quests.find((q) => q.id === 'q_theQuestion');
  assert.ok(finale, 'the finale quest exists');
});

test('ship module tech requirements and skill prerequisites resolve', () => {
  const modules = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/shipModules.json'), 'utf8'));
  const technologies = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/technologies.json'), 'utf8'));
  const skills = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/skills.json'), 'utf8'));
  for (const list of Object.values(modules)) {
    for (const m of list) {
      if (m.requiresTech) assert.ok(technologies[m.requiresTech], `${m.id} requires unknown tech ${m.requiresTech}`);
    }
  }
  for (const [id, node] of Object.entries(skills)) {
    for (const req of node.requires ?? []) {
      assert.ok(skills[req], `skill ${id} requires unknown skill ${req}`);
    }
  }
});

test('dynamic events have choices with effects and outcomes', () => {
  const { events } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/events.json'), 'utf8'));
  const resources = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/resources.json'), 'utf8'));
  for (const ev of events) {
    assert.ok(ev.choices.length >= 2, `${ev.id} needs at least two choices`);
    for (const c of ev.choices) {
      assert.ok(c.outcome && c.outcome.length > 10, `${ev.id} choice lacks an outcome`);
      for (const [res] of Object.entries(c.effects?.giveResource ?? {})) {
        assert.ok(resources[res], `${ev.id} gives unknown resource ${res}`);
      }
    }
  }
});

test('regions cover every region referenced by the design', () => {
  const { regions } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/regions.json'), 'utf8'));
  const ids = new Set(regions.map((r) => r.id));
  for (const required of ['core', 'bulge', 'innerDisk', 'orionSpur', 'perseusArm', 'outerDisk', 'galacticEdge', 'interstellar', 'unknownRegions']) {
    assert.ok(ids.has(required), `missing region ${required}`);
  }
  const total = regions.reduce((s, r) => s + r.systemCount, 0);
  assert.ok(total >= 800, `galaxy should have a substantial system count (got ${total})`);
});

test('index.html loads the stylesheet and the module entry point', () => {
  assert.ok(html.includes('href="styles.css"'));
  assert.ok(html.includes('src="src/main.js"'));
  assert.ok(html.includes('type="module"'));
});

/**
 * BFS over quest unlock sources: initial unlocks (`quests.unlock('...')` in
 * GameState.newGame), direct starts from dialogue/event `effects.quest`, and
 * `rewards.unlockQuest` edges from quests already reachable.
 */
export function unreachableQuestIds({ quests, initialIds, directStartIds }) {
  const byId = new Map(quests.map((q) => [q.id, q]));
  const reachable = new Set([...initialIds, ...directStartIds].filter((id) => byId.has(id)));
  const queue = [...reachable];
  while (queue.length) {
    const id = queue.shift();
    const nextId = byId.get(id)?.rewards?.unlockQuest;
    if (nextId && byId.has(nextId) && !reachable.has(nextId)) {
      reachable.add(nextId);
      queue.push(nextId);
    }
  }
  return quests.map((q) => q.id).filter((id) => !reachable.has(id));
}

test('every quest is reachable by unlock chain BFS from an entry point', () => {
  const { quests } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/quests.json'), 'utf8'));
  const { templates: civs } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/civilizations.json'), 'utf8'));
  const { events } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/events.json'), 'utf8'));
  const gameStateSrc = fs.readFileSync(path.join(ROOT, 'src/sim/GameState.js'), 'utf8');

  const initialIds = [...gameStateSrc.matchAll(/quests\.unlock\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(initialIds.length >= 3, 'initial quest unlocks found in GameState');
  const directStartIds = [];
  for (const civ of civs) {
    for (const node of Object.values(civ.dialogue)) {
      for (const opt of node.options ?? []) {
        if (opt.effects?.quest) directStartIds.push(opt.effects.quest);
      }
    }
  }
  for (const ev of events) {
    for (const c of ev.choices ?? []) {
      if (c.effects?.quest) directStartIds.push(c.effects.quest);
    }
  }

  const unreachable = unreachableQuestIds({ quests, initialIds, directStartIds });
  assert.deepEqual(unreachable, [], `quests with no unlock source: ${unreachable.join(', ')}`);

  // Negative control: a dummy orphan quest must be flagged.
  const withOrphan = [...quests, { id: 'q_dummyOrphan', objectives: [], rewards: {} }];
  assert.ok(
    unreachableQuestIds({ quests: withOrphan, initialIds, directStartIds }).includes('q_dummyOrphan'),
    'guard detects an injected orphan quest'
  );
});

/** Derived value or gameplay output measured after installing `mod` into `slot`. */
function measureModuleStat(state, fn) {
  state.shipSystem.recompute();
  return fn(state);
}

const MINING_YIELD_OUT = (state) => {
  state.ship.cargoCapacity = 1e6;
  return state.resources.mine([{ id: 'iron', quantity: 100 }], state.shipSystem.stats.miningYield).iron ?? 0;
};
const FIRE_DAMAGE_OUT = (state) => {
  state.galaxy = state.galaxy ?? { seed: 424242 };
  state.location.position = { x: 0, y: 0, z: 0 };
  state.combat.hostiles = [{ id: 'h_probe', hp: 1e7, maxHp: 1e7, shield: 0, position: { x: 0, y: 0, z: -10 } }];
  const res = state.combat.playerFire('h_probe');
  return res.ok ? res.damage : 0;
};
const ANALYZE_RESEARCH_OUT = (state) => {
  const def = state.archaeology.catalog[0];
  const inst = state.archaeology.collect(def.id, 'sys_probe', 'site_probe');
  return state.archaeology.analyze(inst.uid)?.researchGain ?? 0;
};
const ANOMALY_RESEARCH_OUT = (state) => {
  const before = state.research.points;
  state.markScanned({ id: 'an_probe', name: 'Probe Anomaly', hazard: 0.4 }, 'anomaly');
  return state.research.points - before;
};
const LIFE_SCAN_XP_OUT = (state) => {
  let xp = 0;
  const orig = state.addXp.bind(state);
  state.addXp = (n) => { xp += n; return orig(n); };
  state.markScanned({ id: 'p_life', name: 'Living World', life: true, type: 'terrestrial' }, 'planet');
  return xp;
};

/**
 * Gameplay consumer probes keyed by raw module stat name (with per-slot
 * overrides where `rate`, `range` and `regen` mean different things).
 * Every metric is a gameplay-observed output, not just the raw JSON value.
 */
const MODULE_STAT_PROBES = {
  thrust: (s) => s.shipSystem.stats.thrust,
  burnEfficiency: (s) => -s.shipSystem.jumpFuelCost(400),
  jumpRange: (s) => s.shipSystem.stats.jumpRange,
  jumpEfficiency: (s) => -s.shipSystem.jumpFuelCost(400),
  chargeTime: (s) => {
    s.ship.fuel = 1000;
    s.galaxy = { distanceLy: () => 20 };
    s.location.systemId = 'origin';
    const r = s.ftl.beginJump('dest');
    const dur = s.ftl._chargeDuration;
    s.ftl.cancelJump();
    return r.ok ? dur : 0;
  },
  output: (s) => s.shipSystem.stats.powerOutput,
  shield: (s) => s.ship.maxShield,
  regen: {
    shield: (s) => { s.ship.shield = 0; s.shipSystem.recharge(1); return s.ship.shield; },
    armor: (s) => { s.ship.hull = 0; s.shipSystem.recharge(1); return s.ship.hull; },
  },
  hull: (s) => s.ship.maxHull,
  damage: FIRE_DAMAGE_OUT,
  rate: {
    weapon: (s) => s.shipSystem.stats.fireRate,
    mining: (s) => 1 / s.shipSystem.miningInterval(),
  },
  range: {
    weapon: (s) => s.shipSystem.stats.weaponRange,
    scanner: (s) => s.shipSystem.stats.scanRange,
  },
  capacity: (s) => s.ship.cargoCapacity,
  yield: MINING_YIELD_OUT,
  resolution: (s) => 1 / s.shipSystem.scanDuration(),
  anomalySense: ANOMALY_RESEARCH_OUT,
  analysis: (s) => s.shipSystem.stats.analysis,
  translation: (s) => s.shipSystem.stats.translation,
  excavation: (s) => 1 / s.shipSystem.surfaceExtractInterval(),
  research: ANALYZE_RESEARCH_OUT,
  xenobiology: LIFE_SCAN_XP_OUT,
  aiAssist: (s) => s.shipSystem.stats.aiAssist,
  hazardResist: (s) => -(5 * 9 - s.shipSystem.stats.hazardResist * 2.2),
  crew: (s) => 1 / s.shipSystem.miningInterval(),
  drones: (s) => 1 / s.shipSystem.miningInterval(),
  miningAssist: MINING_YIELD_OUT,
  scanAssist: (s) => 1 / s.shipSystem.scanDuration(),
  combatAssist: FIRE_DAMAGE_OUT,
  archAssist: (s) => s.shipSystem.stats.analysis,
  automation: ANALYZE_RESEARCH_OUT,
  researchAssist: ANALYZE_RESEARCH_OUT,
  translationAssist: (s) => s.shipSystem.stats.translation,
};

/** Module stats whose gameplay consumer is scheduled in a later roadmap slice. */
const PENDING_MODULE_STAT_CONSUMPTION = {};

function probeFor(slot, rawKey) {
  const entry = MODULE_STAT_PROBES[rawKey];
  if (!entry) return null;
  if (typeof entry === 'function') return entry;
  return entry[slot] ?? null;
}

export function auditModuleStatConsumption(modulesPack, baseData) {
  const failures = [];
  for (const [slot, list] of Object.entries(modulesPack)) {
    const rawKeys = new Set();
    for (const m of list) for (const k of Object.keys(m.stats ?? {})) rawKeys.add(k);
    for (const rawKey of rawKeys) {
      const sample = list.find((m) => m.stats[rawKey] > 0);
      const probe = probeFor(slot, rawKey);
      if (!sample || !probe) {
        failures.push(`${slot}:${rawKey} (no consumer probe)`);
        continue;
      }
      const runWith = (mod) => {
        const shipModules = structuredClone(modulesPack);
        shipModules[slot] = shipModules[slot].map((x) => (x.id === mod.id ? mod : x));
        const state = new GameState({ ...baseData, shipModules });
        state.ship.modules = { ...DEFAULT_LOADOUT, [slot]: mod.id };
        if (slot !== 'weapon') state.ship.modules.weapon = 'wpn_laser';
        return measureModuleStat(state, probe);
      };
      const boosted = {
        ...sample,
        stats: { ...sample.stats, [rawKey]: sample.stats[rawKey] * 2 + 1 },
      };
      const baseVal = runWith(sample);
      const boostedVal = runWith(boosted);
      if (!Number.isFinite(baseVal) || !Number.isFinite(boostedVal) || !(boostedVal > baseVal + 1e-9)) {
        failures.push(`${slot}:${rawKey} (boosting ${rawKey} did not change consumer output: ${baseVal} -> ${boostedVal})`);
      }
    }
  }
  return failures;
}

test('every module stat key is recognised by recompute and consumed by gameplay', async () => {
  const data = await loadAllData();
  const modulesPack = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/shipModules.json'), 'utf8'));
  assert.deepEqual(Object.keys(PENDING_MODULE_STAT_CONSUMPTION), [],
    'pending consumption whitelist must be empty: every module stat is consumed');

  const failures = auditModuleStatConsumption(modulesPack, data);
  assert.deepEqual(failures, [], `dead module stats:\n${failures.join('\n')}`);

  // Negative control: injecting a made-up stat key must fail the audit.
  const poisoned = structuredClone(modulesPack);
  poisoned.engine[0].stats.deadTestStat = 5;
  const poisonedFailures = auditModuleStatConsumption(poisoned, data);
  assert.ok(poisonedFailures.some((f) => f.startsWith('engine:deadTestStat')), 'guard rejects an injected dead stat key');
});

// ---- Phase 1.2 / 1.3: skill bonuses and tech capabilities --------------------

const PROBE_GALAXY = createGalaxy('cap-probe-seed', dataCacheProbeRegions());
function dataCacheProbeRegions() {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/regions.json'), 'utf8'));
  return raw.regions ?? raw;
}

const REP_DELTA_OUT = (state) => {
  const cid = state.civs.all()[0].id;
  const r0 = state.civs.get(cid).reputation;
  state.civs.adjustReputation(cid, 0.05);
  return state.civs.get(cid).reputation - r0;
};

const SKILL_BONUS_PROBES = {
  research: (s) => s.shipSystem.stats.research,
  repair: (s) => s.shipSystem.stats.hullRegen,
  powerEfficiency: (s) => -s.shipSystem.stats.powerDraw,
  miningYield: MINING_YIELD_OUT,
  analysis: (s) => s.shipSystem.stats.analysis,
  translation: (s) => s.shipSystem.stats.translation,
  combat: FIRE_DAMAGE_OUT,
  hazardResist: (s) => -(5 * 9 - s.shipSystem.stats.hazardResist * 2.2),
  tradePrice: (s) => {
    const cid = s.civs.all()[0].id;
    const rid = Object.entries(s.data.resources).sort((a, b) => (b[1].value ?? 0) - (a[1].value ?? 0))[0][0];
    return -s.resources.buyPrice(rid, 1, cid);
  },
  scanSpeed: (s) => 1 / s.shipSystem.scanDuration(),
  xp: (s) => { s.xpForLevel = () => 1e9; const b = s.player.xp; s.addXp(100); return s.player.xp - b; },
  fuelSaving: (s) => -s.shipSystem.jumpFuelCost(400),
  salvage: (s) => {
    s.ship.cargoCapacity = 1e6;
    s.combat.wrecks = [{ id: 'w_s', resource: 'iron', qty: 20, position: { x: 0, y: 0, z: 0 } }];
    return s.combat.salvageWreck('w_s').qty;
  },
  evidenceChance: (s) => {
    s.archaeology.analysisChance = () => 0;
    const def = [...s.archaeology.catalog].sort((a, b) => (b.supports?.length ?? 0) - (a.supports?.length ?? 0))[0];
    let ev = 0;
    for (let i = 0; i < 40; i++) {
      const inst = s.archaeology.collect(def.id, 'sys', `site${i}`);
      ev += s.archaeology.analyze(inst.uid).evidence.length;
    }
    return ev;
  },
  anomalyResearch: ANOMALY_RESEARCH_OUT,
  diplomacy: REP_DELTA_OUT,
  xenobiology: LIFE_SCAN_XP_OUT,
  aiAssist: ANALYZE_RESEARCH_OUT,
};

const TECH_CAP_PROBES = {
  fastLearning: (s) => s.shipSystem.stats.research,
  gateConstruction: (s) => s.shipSystem.stats.jumpRange,
  burstFire: (s) => s.shipSystem.burstShotsPerTrigger(),
  quantumScanning: (s) => s.shipSystem.stats.scanRange,
  probabilityWeapons: (s) => {
    s.galaxy = PROBE_GALAXY;
    s.ship.modules.weapon = 'wpn_laser';
    s.shipSystem.recompute();
    s.location.position = { x: 0, y: 0, z: 0 };
    const foe = { id: 'critD', hp: 1e9, maxHp: 1e9, shield: 0, position: { x: 0, y: 0, z: -10 } };
    let sum = 0;
    for (let i = 0; i < 60; i++) {
      s.combat.hostiles = [foe];
      s.clock.stardate += 0.37;
      sum += s.combat.playerFire(foe.id).damage;
    }
    return sum;
  },
  precisionDating: (s) => {
    const def = s.archaeology.catalog.find((d) => d.tier >= 3) ?? s.archaeology.catalog[0];
    s.shipSystem.stats.analysis = 1;
    s.shipSystem.stats.translation = 1;
    return s.archaeology.analysisChance(def);
  },
  matterRelay: (s) => {
    s.galaxy = PROBE_GALAXY;
    s.location.systemId = PROBE_GALAXY.homeSystemId;
    s.ship.fuel = 1;
    s.shipSystem.stats.jumpRange = 1e6;
    const target = PROBE_GALAXY.systemsWithinLy(s.location.systemId, 1e9)
      .filter((e) => e.distanceLy > 1).sort((a, b) => a.distanceLy - b.distanceLy)[0]?.system.id;
    return target && s.ftl.canJump(s.location.systemId, target).ok ? 1 : 0;
  },
  gravityModelling: (s) => s.shipSystem.landingRangeFactor(),
  farsight: (s) => (farsightFilterAvailable(s.tech.capabilities()) ? 1 : 0),
  diplomacy: REP_DELTA_OUT,
  culturalInsight: (s) => {
    const hint = Modals.prototype._dialogueHint.call(
      { state: s, i18n: { t: (k, v) => k + JSON.stringify(v) } },
      { quest: 'q_firstSurvey', reputation: 2 }
    );
    return hint ? hint.length : 0;
  },
  trade: (s) => -s.resources.buyPrice('iron', 10, s.civs.all()[0].id),
  espionage: (s) => (s.resources.hasMarketIntel() ? 1 : 0),
  xenotechIntegration: (s) => {
    s.ship.modules.ftl = 'ftl_ancient';
    s.shipSystem.recompute();
    return -s.shipSystem.stats.powerDraw;
  },
  xenobiology: LIFE_SCAN_XP_OUT,
};

export function auditSkillBonuses(skillsPack, baseData) {
  const failures = [];
  const keys = new Set();
  for (const [id, node] of Object.entries(skillsPack)) {
    if (id.startsWith('_')) continue;
    for (const k of Object.keys(node.effects?.bonuses ?? {})) keys.add(k);
  }
  for (const k of Object.keys(SKILL_BONUS_PROBES)) {
    if (!keys.has(k)) failures.push(`probe for ${k} not present in skills.json`);
  }
  for (const k of keys) {
    const skillId = Object.keys(skillsPack).find(
      (id) => !id.startsWith('_') && skillsPack[id].effects?.bonuses?.[k] !== undefined
    );
    const probe = SKILL_BONUS_PROBES[k];
    if (!probe) { failures.push(`skill bonus ${k} has no consumer probe`); continue; }
    const run = (ids) => {
      const st = new GameState(baseData);
      st.ship.modules = { ...DEFAULT_LOADOUT, weapon: 'wpn_laser' };
      st.player.skills = [...ids];
      st.shipSystem.recompute();
      return probe(st);
    };
    const a = run([]);
    const b = run([skillId]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || !(b > a + 1e-9)) {
      failures.push(`skill bonus ${k} (${skillId}) unconsumed: ${a} -> ${b}`);
    }
  }
  return failures;
}

export function auditTechCapabilities(techsPack, baseData) {
  const failures = [];
  const caps = new Set();
  for (const [id, t] of Object.entries(techsPack)) {
    if (id.startsWith('_')) continue;
    for (const c of t.unlocks?.capabilities ?? []) caps.add(c);
  }
  for (const c of caps) {
    const probe = TECH_CAP_PROBES[c];
    if (!probe) { failures.push(`tech capability ${c} has no consumer probe`); continue; }
    const run = (hasCap) => {
      const st = new GameState(baseData);
      st.ship.modules = { ...DEFAULT_LOADOUT, weapon: 'wpn_laser' };
      if (hasCap) st.techCapabilities.push(c);
      st.shipSystem.recompute();
      return probe(st);
    };
    const a = run(false);
    const b = run(true);
    if (!Number.isFinite(a) || !Number.isFinite(b) || !(b > a + 1e-9)) {
      failures.push(`tech capability ${c} unconsumed: ${a} -> ${b}`);
    }
  }
  return failures;
}

test('every skill bonus key is consumed with zero pending lists', async () => {
  const data = await loadAllData();
  const skills = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/skills.json'), 'utf8'));
  assert.deepEqual(auditSkillBonuses(skills, data), []);
  const poisoned = structuredClone(skills);
  const firstId = Object.keys(poisoned).find((id) => !id.startsWith('_'));
  poisoned[firstId].effects = { ...(poisoned[firstId].effects ?? {}), bonuses: { ...(poisoned[firstId].effects?.bonuses ?? {}), deadBonusKey: 1 } };
  assert.ok(auditSkillBonuses(poisoned, data).some((f) => f.includes('deadBonusKey')));
});

test('every technology capability is consumed with zero pending lists', async () => {
  const data = await loadAllData();
  const techs = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/technologies.json'), 'utf8'));
  assert.deepEqual(auditTechCapabilities(techs, data), []);
  const poisoned = structuredClone(techs);
  poisoned.energy_cell.unlocks.capabilities.push('deadCapabilityKey');
  assert.ok(auditTechCapabilities(poisoned, data).some((f) => f.includes('deadCapabilityKey')));
});
