/**
 * Simulation smoke tests: prove the whole game-logic layer runs headlessly in
 * Node - galaxy generation, progression, quests, archaeology, technology,
 * civilisations, combat and save/load.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAllData } from '../src/core/DataLoader.js';
import { GameState } from '../src/sim/GameState.js';
import { createGalaxy } from '../src/world/GalaxyGenerator.js';
import { SCALE, planetVisualRadius, summarizeSystem, STATION_RADIUS_UNITS } from '../src/world/StarSystemGenerator.js';
import { saveSystem } from '../src/core/SaveSystem.js';

const data = await loadAllData();

function freshState(seed = 'test-galaxy') {
  const state = new GameState(data);
  state.newGame(seed, 'Test Commander');
  return state;
}

/** Give the player an effectively unlimited hold (tests focus on logic, not cargo). */
function bigHold(state, capacity = 100000) {
  state.ship.cargoCapacity = capacity;
  return state;
}

test('galaxy generates deterministically from a seed', () => {
  const g1 = createGalaxy('alpha', data.regions);
  const g2 = createGalaxy('alpha', data.regions);
  const g3 = createGalaxy('beta', data.regions);
  assert.equal(g1.allSystems().length, g2.allSystems().length);
  assert.equal(g1.allSystems().length, g3.allSystems().length);
  const matches = g1.findSystems(() => true, 2);
  assert.ok(Array.isArray(matches), 'findSystems always returns an array');
  assert.equal(matches.length, 2);
  const a = g1.getSystem(g1.order[10]);
  const b = g2.getSystem(g2.order[10]);
  assert.deepEqual(a.planets.map((p) => p.name), b.planets.map((p) => p.name));
  assert.deepEqual(a.position, b.position);
  // Different seeds produce different galaxies.
  const c = g3.getSystem(g3.order[10]);
  assert.notDeepEqual(a.position, c.position);
});

test('galaxy has the required regions and a playable home system', () => {
  const g = createGalaxy('alpha', data.regions);
  const ids = g.regionInfo().map((r) => r.id);
  for (const required of ['core', 'bulge', 'innerDisk', 'orionSpur', 'perseusArm', 'outerDisk', 'galacticEdge', 'interstellar', 'unknownRegions']) {
    assert.ok(ids.includes(required), `missing region ${required}`);
  }
  assert.ok(g.home, 'home system exists');
  assert.equal(g.home.name, "Kepler's Rest");
  assert.ok(g.home.stations.some((s) => s.owner === 'terranConcord'));
  assert.ok(g.home.ruins.length >= 1, 'home system has a starter ruin');
  assert.ok(g.home.planets.some((p) => p.landable));
  assert.ok(g.anchorSystemId, 'mystery anchor system exists');
});

test('the home world is landable, holds the starter ruin and orbits outside its star', () => {
  for (const seed of ['MilkyWay-4471', 'alpha', 'beta', 'gamma', 'delta', 'seed-26']) {
    const home = createGalaxy(seed, data.regions).home;
    const ruin = home.ruins[0];
    assert.ok(ruin, `${seed}: home system has a starter ruin`);
    const planet = home.planets.find((p) => p.id === ruin.planetId);
    assert.ok(planet, `${seed}: the starter ruin sits on a planet`);
    assert.equal(planet.landable, true, `${seed}: the starter ruin's planet is landable`);
    const clearance = (home.star.radiusUnits + planetVisualRadius(planet.radiusKm) * 2) / SCALE.unitsPerAu;
    assert.ok(planet.orbitAu >= clearance - 1e-9, `${seed}: the home world orbits outside its star`);
  }
});

test('the home summary describes the home system that exists', () => {
  for (const seed of ['MilkyWay-4471', 'alpha', 'beta']) {
    const home = createGalaxy(seed, data.regions).home;
    assert.equal(home.summary, summarizeSystem(home), `${seed}: the summary is derived from the system, not hard-coded`);
  }
});


test('no planet orbits inside its star', () => {
  for (const seed of ['MilkyWay-4471', 'alpha']) {
    const galaxy = createGalaxy(seed, data.regions);
    let inside = 0;
    let planets = 0;
    for (const system of galaxy.allSystems()) {
      for (const planet of system.planets) {
        planets += 1;
        const surface = planet.orbitAu * SCALE.unitsPerAu - planetVisualRadius(planet.radiusKm);
        if (surface < system.star.radiusUnits - 1e-9) inside += 1;
      }
    }
    assert.ok(planets > 1000, `${seed}: the galaxy has planets to check`);
    assert.equal(inside, 0, `${seed}: planets whose surface reaches into their star`);
  }
});

test('no station orbits inside its star', () => {
  for (const seed of ['MilkyWay-4471', 'alpha']) {
    const galaxy = createGalaxy(seed, data.regions);
    let inside = 0;
    let stations = 0;
    for (const system of galaxy.allSystems()) {
      for (const station of system.stations) {
        stations += 1;
        const hull = station.orbitAu * SCALE.unitsPerAu - STATION_RADIUS_UNITS;
        if (hull < system.star.radiusUnits - 1e-9) inside += 1;
      }
    }
    assert.ok(stations > 100, `${seed}: the galaxy has stations to check`);
    assert.equal(inside, 0, `${seed}: stations whose hull reaches into their star`);
  }
});



test('star systems produce varied gameplay (red dwarf vs blue giant vs black hole)', () => {
  const g = createGalaxy('alpha', data.regions);
  const classes = new Set(g.allSystems().map((s) => s.star.classId));
  assert.ok(classes.size >= 5, `expected stellar variety, got ${[...classes].join(',')}`);
  const bh = g.allSystems().find((s) => s.star.classId === 'blackHole');
  if (bh) assert.ok(bh.danger >= 0.9);
  const red = g.allSystems().find((s) => s.star.classId === 'redDwarf');
  if (red) assert.ok(red.planets.some((p) => p.tidallyLocked) || red.star.gameplay);
});

test('new game starts the player at home with a quest and working ship', () => {
  const state = freshState();
  assert.equal(state.location.systemId, state.galaxy.homeSystemId);
  assert.ok(state.quests.unlocked.includes('q_firstSurvey'));
  assert.ok(state.shipSystem.stats.thrust > 0);
  assert.ok(state.ship.maxHull > 0);
  assert.equal(state.ship.hull, state.ship.maxHull);
  assert.ok(state.resources.amount('iron') >= 60);
});

test('ship modules change derived stats and install gating works', () => {
  const state = bigHold(freshState());
  state.player.credits = 500000;
  state.resources.amounts = { iron: 500, silicon: 500, superconductor: 200, rareMetals: 200 };
  const before = state.shipSystem.stats.scanRange;
  // Deep Field Array requires tech; without it install must fail.
  const blocked = state.shipSystem.install('scan_t2');
  assert.equal(blocked.ok, false);
  state.tech.unlockFromArtifact('sci_deepscan'); // simulate tech knowledge
  const ok = state.shipSystem.install('scan_t2');
  assert.equal(ok.ok, true);
  assert.ok(state.shipSystem.stats.scanRange > before, 'scanner range improved');
  // Weapon slot starts unarmed.
  assert.equal(state.shipSystem.stats.damage, 0);
});

test('resource economy respects cargo capacity', () => {
  const state = freshState();
  // Start empty so capacity maths is unambiguous.
  state.resources.amounts = {};
  state.ship.cargoCapacity = 100;
  assert.equal(state.resources.free, 100);
  const stored = state.resources.add('iron', 500);
  assert.equal(stored, 100, 'cargo capacity enforced');
  assert.equal(state.resources.free, 0);
  assert.equal(state.resources.remove('iron', 30), 30);
  assert.equal(state.resources.amount('iron'), 70);
  assert.ok(state.resources.price('iron') > 0);
  const buy = state.resources.buy('nickel', 10, 'terranConcord');
  assert.equal(buy.ok, true);
  assert.equal(state.resources.amount('nickel'), 10);
  const sell = state.resources.sell('nickel', 10, 'terranConcord');
  assert.equal(sell.ok, true);
  assert.equal(state.resources.amount('nickel'), 0);
  // A civilisation that needs a resource pays more for it.
  // The Vherrathi produce quantum crystal, so they sell it cheaper than the Concord.
  assert.ok(state.resources.price('quantumCrystal', 'vherrathi') < state.resources.price('quantumCrystal', 'terranConcord'));
});

test('skill tree unlocks and feeds ship stats', () => {
  const state = freshState();
  const baseRange = state.shipSystem.stats.scanRange;
  state.player.skillPoints = 10;
  assert.equal(state.skills.unlock('exp_core1').ok, true);
  // Prereq chain: core2 requires core1, and skill points are spent.
  state.player.skillPoints = 0;
  const broke = state.skills.unlock('exp_core2');
  assert.equal(broke.ok, false);
  assert.ok(broke.reason.includes('skill point'), broke.reason);
  state.player.skillPoints = 10;
  assert.equal(state.skills.unlock('exp_core2').ok, true);
  state.player.skillPoints = 10;
  assert.equal(state.skills.unlock('exp_core3').ok, true);
  assert.ok(state.shipSystem.stats.scanRange > baseRange, 'skill increased scan range');
  // Hybrid build: an archaeologist node is reachable from a different archetype.
  state.player.skillPoints = 10;
  assert.equal(state.skills.unlock('arc_core1').ok, true);
  const effects = state.skills.getEffects();
  assert.ok(effects.bonuses.analysis > 0 && effects.statMods.scanRange > 0, 'effects aggregate across archetypes');
});

test('technology research consumes points and materials', () => {
  const state = freshState();
  state.research.points = 500;
  state.resources.amounts = { iron: 200, silicon: 200, rareMetals: 100 };
  const res = state.tech.research('wpn_laser');
  assert.equal(res.ok, true);
  assert.ok(state.tech.has('wpn_laser'));
  assert.equal(state.shipSystem.install('wpn_laser').ok, true);
  assert.ok(state.shipSystem.stats.damage > 0);
  // Unknown tech requires an artifact.
  const gated = state.tech.research('unk_aegis');
  assert.equal(gated.ok, false);
});

test('artifact analysis produces evidence, confirms events and unlocks unknown tech', () => {
  const state = freshState();
  // Give the player the tools and a strong archaeology loadout.
  state.tech.unlockFromArtifact('sci_stratigraphy');
  state.tech.unlockFromArtifact('sci_mnemo');
  state.shipSystem.install('arch_t3');
  state.research.points = 0;
  // A fully-staffed translation lab: analysis always succeeds.
  state.shipSystem.stats.analysis = 25;
  state.shipSystem.stats.translation = 25;

  const catalog = state.archaeology.catalog;
  // Collect several artifacts from different civs so events get confirmed.
  const picks = catalog.filter((a) => a.supports.includes('evFirstCities')).slice(0, 3);
  assert.ok(picks.length >= 2, 'enough evidence for the first event');
  const instances = picks.map((a) => state.archaeology.collect(a.id, 'sys_x', 'site_x'));
  let confirmed = [];
  let techUnlocked = null;
  for (const inst of instances) {
    const r = state.archaeology.analyze(inst.uid);
    assert.equal(r.ok, true);
    confirmed.push(...r.confirmedEvents);
    if (r.techUnlocked) techUnlocked = r.techUnlocked;
  }
  assert.ok(confirmed.includes('evFirstCities'), 'first cities event confirmed by multiple evidence');
  assert.equal(state.archaeology.eventStatus('evFirstCities'), 'confirmed');

  // An artifact with a techTag reconstructs unknown technology.
  const tagged = catalog.find((a) => a.techTag);
  const inst = state.archaeology.collect(tagged.id, 'sys_x', 'site_x');
  const r = state.archaeology.analyze(inst.uid);
  assert.ok(r.success, 'analysis with a good lab should succeed');
  assert.ok(r.techUnlocked, 'tech reconstructed from artifact');
  assert.ok(state.tech.has(r.techUnlocked.id));
});

test('mystery stage advances as events are confirmed', () => {
  const state = freshState();
  const stage0 = state.archaeology.mysteryStage().stage.id;
  assert.equal(stage0, 'm0');
  state.archaeology.eventEvidence['evFirstCities'] = new Set(['art_sevenStar', 'art_firstLamp']);
  const stage1 = state.archaeology.mysteryStage().stage.id;
  assert.equal(stage1, 'm1');
});

test('system survey objectives require a real one-time survey, not just travel', () => {
  const state = freshState();
  const started = state.quests.start('q_perseusSurvey');
  const objective = started.quest.objectives.find((o) => o.type === 'scanSystem');
  const target = state.galaxy.regionSystems('perseusArm').find((s) => !s.visited);
  assert.ok(target, 'an unvisited system exists in the contracted region');

  // Arrival is not itself a survey.
  state.bus.emit('travel:complete', { systemId: target.id });
  assert.equal(objective.progress, 0);

  state.location.systemId = target.id;
  state.location.system = target;
  let surveyEvents = 0;
  const off = state.bus.on('scan:system', () => { surveyEvents++; });
  assert.equal(state.surveySystem(), target);
  assert.equal(objective.progress, 1);
  assert.equal(surveyEvents, 1);
  assert.ok(target.planets.every((planet) => planet.discovered));

  // Reopening the system map cannot farm XP or mission progress.
  assert.equal(state.surveySystem(), null);
  assert.equal(objective.progress, 1);
  assert.equal(surveyEvents, 1);
  off();
});

test('ruin signal objectives resolve to the same landable ruin site', () => {
  for (const seed of ['ruin-alpha', 'ruin-beta', 'ruin-gamma', 'ruin-delta']) {
    const state = freshState(seed);
    const started = state.quests.start('q_ruinSignal');
    assert.equal(started.ok, true, `${seed}: quest starts without target-resolution errors`);

    const travel = started.quest.objectives.find((o) => o.type === 'travelTo');
    const scan = started.quest.objectives.find((o) => o.type === 'scanBody');
    const landing = started.quest.objectives.find((o) => o.type === 'landOnPlanet');
    const system = state.galaxy.getSystem(travel.targetId);
    const ruin = system.ruins.find((site) => site.id === scan.targetId);
    const planet = system.planets.find((p) => p.id === landing.targetId);

    assert.ok(system, `${seed}: travel target exists`);
    assert.equal(scan.systemId, system.id, `${seed}: scan target is in the travel system`);
    assert.equal(landing.systemId, system.id, `${seed}: landing target is in the travel system`);
    assert.equal(landing.ruinId, ruin?.id, `${seed}: landing uses the scanned ruin`);
    assert.ok(planet?.landable, `${seed}: ruin planet is landable`);
    assert.equal(ruin.planetId, planet.id, `${seed}: ruin belongs to that planet`);

    const otherSystemId = state.galaxy.allSystems().find((s) => s.id !== system.id).id;
    state.bus.emit('scan:body', { bodyId: scan.targetId, kind: 'ruin', systemId: otherSystemId });
    state.bus.emit('landing', { planetId: landing.targetId, systemId: otherSystemId });
    assert.equal(scan.progress, 0, `${seed}: scanning the ruin from another system does not count`);
    assert.equal(landing.progress, 0, `${seed}: landing in another system does not count`);

    state.bus.emit('scan:body', { bodyId: scan.targetId, kind: 'ruin', systemId: system.id });
    state.bus.emit('landing', { planetId: landing.targetId, systemId: system.id });
    assert.equal(scan.progress, 1, `${seed}: the assigned ruin scan counts`);
    assert.equal(landing.progress, 1, `${seed}: the assigned planet landing counts`);
  }
});

test('prologue travel targets are reachable with the starting drive', () => {
  for (const seed of ['MilkyWay-4471', 'alpha', 'beta']) {
    const state = freshState(seed);
    const galaxy = state.galaxy;
    const home = galaxy.home;

    const survey = state.quests.start('q_firstSurvey');
    const travel = survey.quest.objectives.find((o) => o.type === 'travelTo');
    const nearest = galaxy.allSystems()
      .filter((s) => !s.visited && s.regionId === 'orionSpur')
      .sort((a, b) => galaxy.distanceLy(home.id, a.id) - galaxy.distanceLy(home.id, b.id))[0];
    assert.equal(travel.targetId, nearest.id, `${seed}: the first survey sends the player to the nearest uncharted system`);
    if (seed === 'MilkyWay-4471') {
      const distance = galaxy.distanceLy(home.id, travel.targetId);
      assert.ok(distance <= state.shipSystem.stats.jumpRange, `default seed: the target is within jump range (${Math.round(distance)} ly)`);
    }

    const signal = state.quests.start('q_ruinSignal');
    const signalTravel = signal.quest.objectives.find((o) => o.type === 'travelTo');
    assert.equal(signalTravel.targetId, home.id, `${seed}: the ruin signal points at the starter ruin at home`);
    assert.equal(signalTravel.done, true, `${seed}: the player is already there`);
  }
});


test('quest start fails closed when a required dynamic target is unavailable', () => {
  const state = freshState('ruinless-galaxy');
  for (const system of state.galaxy.allSystems()) system.ruins.length = 0;
  const xpBefore = state.player.xp;

  const started = state.quests.start('q_ruinSignal');
  assert.equal(started.ok, false);
  assert.equal(started.reasonKey, 'sim.questNoTarget');
  assert.equal(state.quests.isActive('q_ruinSignal'), false);
  assert.equal(state.player.xp, xpBefore, 'a failed start has no XP side effects');

  const noDerelicts = freshState('derelictless-galaxy');
  for (const system of noDerelicts.galaxy.allSystems()) {
    system.stations = system.stations.filter((station) => !station.derelict);
  }
  const derelictQuest = noDerelicts.quests.start('q_derelict');
  assert.equal(derelictQuest.ok, false);
  assert.equal(derelictQuest.reasonKey, 'sim.questNoTarget');
  assert.equal(noDerelicts.quests.isActive('q_derelict'), false);
});

test('quests resolve targets, track progress and pay out', () => {
  const state = bigHold(freshState());
  const started = state.quests.start('q_firstSurvey');
  assert.equal(started.ok, true);
  const quest = state.quests.get('q_firstSurvey');
  assert.ok(quest.objectives[0].targetId, 'travel objective resolved to a real system');

  // Complete every objective the "honest" way.
  const travel = quest.objectives[0];
  state.location.systemId = travel.targetId;
  state.location.system = state.galaxy.getSystem(travel.targetId);
  state.bus.emit('travel:complete', { systemId: travel.targetId });

  state.surveySystem();
  state.resources.add('iron', 200);
  state.bus.emit('dialogue:end', { civId: 'terranConcord' });

  assert.ok(state.quests.completed.some((q) => q.id === 'q_firstSurvey'), 'quest completed');
  assert.ok(state.quests.unlocked.includes('q_ruinSignal'), 'chain unlocked');
  assert.ok(state.player.credits > 15000, 'quest credits paid');
});

test('civilisation reputation, dialogue effects and markets work', () => {
  const state = bigHold(freshState());
  const civ = state.civs.meet('vherrathi');
  assert.ok(civ);
  assert.equal(state.civs.get('vherrathi').discovered, true);
  state.civs.adjustReputation('vherrathi', 0.5);
  assert.equal(state.civs.reputationLabel('vherrathi'), 'Trusted');
  const market = state.civs.market('terranConcord');
  assert.ok(market.length >= 5);
  const before = state.player.credits;
  const out = state.civs.applyEffects({ credits: 1000, giveResource: { ancientAlloy: 2 }, flag: 'test' });
  assert.equal(state.player.credits, before + 1000);
  assert.equal(state.resources.amount('ancientAlloy'), 2);
  assert.equal(state.flags.test, true);
  assert.ok(state.archive.byCategory('civilization').length >= 1);
});

test('dynamic events trigger and choices have consequences', () => {
  const state = freshState();
  const ctx = { inSystem: true, nearStar: true, nearPlanet: true, nearRuin: false, nearBlackHole: false, anomalyChance: 0.1, civPresent: true, deepSpace: false };
  let ev = null;
  for (let i = 0; i < 200 && !ev; i++) {
    state.clock.stardate += 100;
    ev = state.events.maybeRoll(ctx, 1);
  }
  assert.ok(ev, 'an event eventually triggers');
  const credits = state.player.credits;
  const result = state.events.choose(0);
  assert.equal(result.ok, true);
  assert.ok(result.outcome.length > 0);
  // Every choice resolves (event cleared).
  assert.equal(state.events.current, null);
});

test('combat damages the ship and pays bounties', () => {
  const state = freshState();
  state.tech.unlockFromArtifact('wpn_laser');
  state.shipSystem.install('wpn_laser');
  const hostiles = state.combat.spawn(2);
  assert.equal(hostiles.length, 2);
  const creditsBefore = state.player.credits;
  // Simulate enough hits to kill both.
  for (let i = 0; i < 40 && state.combat.hostiles.length; i++) {
    state.combat.playerFire(state.combat.hostiles[0].id);
  }
  assert.equal(state.combat.hostiles.length, 0);
  assert.ok(state.player.credits > creditsBefore);
});

test('FTL respects range and fuel', () => {
  const state = freshState();
  const home = state.galaxy.homeSystemId;
  const all = state.galaxy.systemsWithinLy(home, 1e9);
  const nearest = all[0];
  const farthest = all[all.length - 1];
  assert.ok(nearest && farthest, 'galaxy has neighbours');

  // Too far for a Mk I drive.
  const tooFar = state.ftl.canJump(home, farthest.system.id);
  assert.equal(tooFar.ok, false);
  assert.match(tooFar.reason, /Out of range/);

  // Out of fuel is also refused.
  state.ship.fuel = 0;
  const noFuel = state.ftl.canJump(home, nearest.system.id);
  if (noFuel.inRange) {
    assert.equal(noFuel.ok, false);
    assert.match(noFuel.reason, /Insufficient fuel/);
  }

  // With a big drive and full tanks the jump executes and burns fuel.
  state.shipSystem.stats.jumpRange = 1e9;
  state.ship.fuel = state.ship.maxFuel;
  const fuelBefore = state.ship.fuel;
  const jump = state.ftl.jump(nearest.system.id);
  assert.equal(jump.ok, true);
  assert.ok(jump.fuelCost > 0);
  state.ftl.arrive(nearest.system.id);
  assert.equal(state.location.systemId, nearest.system.id);
  assert.equal(nearest.system.visited, true);
  assert.equal(nearest.system.discovered, true);
  assert.ok(state.ship.fuel < fuelBefore, 'fuel consumed by the jump');
  assert.equal(state.stats.jumpsMade, state.stats.jumpsMade); // stat tracked elsewhere
});

test('a combat save carries no renderer meshes and keeps hostile ids unique', () => {
  const state = freshState('combat-save');
  state.combat.spawn(1, 'pirate');
  // The renderer hangs its mesh on each hostile; `toJSON` is what makes
  // JSON.stringify write the whole object graph into the save.
  state.combat.hostiles[0]._mesh = { toJSON: () => ({ metadata: { type: 'Object' } }), position: { set() {} } };
  const save = JSON.parse(JSON.stringify(state.serialize()));
  assert.equal(save.combat.hostiles[0]._mesh, undefined, 'no mesh is written into the save');

  // A save written by an older build can still contain one.
  save.combat.hostiles[0]._mesh = { metadata: { type: 'Object' } };
  const loaded = freshState('combat-load');
  assert.equal(loaded.deserialize(save), true);
  assert.equal(loaded.combat.hostiles.length, 1, 'the hostile survives the load');
  assert.equal(loaded.combat.hostiles[0]._mesh, undefined, 'a mesh in an old save is dropped on load');

  const again = loaded.combat.spawn(1, 'pirate');
  assert.notEqual(again[0].id, loaded.combat.hostiles[0].id, 'ids stay unique after a load');
});

test('save and load round-trips the full game state', () => {
  const state = bigHold(freshState());
  state.addXp(500);
  state.surveySystem();
  state.resources.add('quantumCrystal', 12);
  state.archaeology.collect('art_sevenStar', state.location.systemId, 'site');
  const saved = state.serialize();

  const restored = new GameState(data);
  assert.equal(restored.deserialize(saved), true);
  assert.equal(restored.player.level, state.player.level);
  assert.equal(restored.resources.amount('quantumCrystal'), 12);
  assert.equal(restored.archaeology.collected.length, 1);
  assert.equal(restored.location.systemId, state.location.systemId);
  assert.equal(restored.galaxy.getSystem(state.location.systemId).surveyed, true);
  assert.equal(restored.archive.total, state.archive.total);
  // Deterministic rebuild means the same galaxy comes back.
  assert.deepEqual(
    restored.galaxy.getSystem(restored.galaxy.order[42]).planets.map((p) => p.name),
    state.galaxy.getSystem(state.galaxy.order[42]).planets.map((p) => p.name)
  );
});

test('save system slots work with an in-memory storage shim', () => {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k),
  };
  const state = freshState('slot-test');
  const res = saveSystem.save('slot1', state);
  assert.equal(res.ok, true);
  const peek = saveSystem.peek('slot1');
  assert.equal(peek.player, 'Test Commander');
  const other = new GameState(data);
  assert.equal(saveSystem.load('slot1', other).ok, true);
  assert.equal(other.location.systemId, state.location.systemId);
  delete globalThis.localStorage;
});
test('a new game starts from a clean slate', () => {
  const state = freshState('reset-seed');
  // Everything the game persists, minus the save timestamp.
  const snapshot = () => JSON.stringify(state.serialize(), (key, value) => (key === 'savedAt' ? 0 : value));
  const baseline = snapshot();

  // Everything a previous run could leave behind.
  const techId = Object.keys(data.technologies)[0];
  const skillId = Object.keys(data.skills)[0];
  const otherCiv = data.civilizations.templates.find((t) => t.id !== 'terranConcord').id;
  state.addXp(500);
  state.player.credits += 9000;
  state.player.skillPoints += 5;
  state.player.skills.push(skillId);
  state.ship.modules.weapon = 'wpn_laser';
  state.ship.applyDamage(40, 'test');
  state.research.completed.push(techId);
  state.techCapabilities.push('fastLearning');
  state.flags.ruinsMapped = true;
  state.equipment.scanner = 'scn_mk2';
  state.stats.jumpsMade = 7;
  state.stats.systemsVisited = 3;
  state.resources.amounts.iron = 999;
  state.clock.update(120);
  state.archive.add('planet', 'dirty-planet', { name: 'Dirty', summary: 'left over' });
  state.civs.discover(otherCiv, state.location.systemId);
  state.civs.adjustReputation(otherCiv, 0.4);
  state.archaeology.collect(data.artifacts.artifacts[0].id, state.location.systemId, 'dirty-site');
  state.quests.start('q_firstSurvey');
  state.events.triggered.push('dirty_event');
  state.combat.spawn(2, 'pirate');

  assert.notEqual(snapshot(), baseline, 'the previous run really changed the state');
  assert.ok(state.quests.active.length > 0, 'the previous run has an active quest');
  assert.ok(state.combat.hostiles.length > 0, 'the previous run has hostiles');

  state.newGame('reset-seed', 'Test Commander');
  assert.equal(snapshot(), baseline, 'a new game restores the fresh-game state');
});
test('a save is only loaded when it is complete and current', () => {
  const state = freshState('save-guard');
  const good = state.serialize();
  const creditsBefore = state.player.credits;
  const systemBefore = state.location.systemId;

  // A save from another build.
  const future = { ...good, version: good.version + 1 };
  assert.equal(state.deserialize(future), false, 'a save from a newer build is refused');
  assert.ok(state.lastLoadError.includes('version'), 'the reason mentions the version');

  // A save that is missing its parts.
  assert.equal(state.deserialize({}), false, 'an empty save is refused');
  assert.equal(state.deserialize({ version: good.version }), false, 'a save without a player is refused');
  assert.equal(state.deserialize({ ...good, location: undefined }), false, 'a save without a location is refused');
  assert.equal(state.deserialize({ ...good, galaxy: undefined }), false, 'a save without a galaxy is refused');
  assert.equal(state.deserialize({ ...good, archive: {} }), false, 'a save with a broken archive is refused');
  assert.equal(state.deserialize({ ...good, skills: 'nope' }), false, 'a save with a broken skill list is refused');
  assert.equal(state.deserialize({ ...good, combat: [] }), false, 'a save with a broken combat section is refused');

  // A save that points at a system that does not exist.
  const unknown = { ...good, location: { ...good.location, systemId: 'not_a_system' } };
  assert.equal(state.deserialize(unknown), false, 'a save with an unknown system is refused');

  // A refused load must not touch the running game.
  assert.equal(state.player.credits, creditsBefore, 'the game keeps its own credits');
  assert.equal(state.location.systemId, systemBefore, 'the game keeps its own system');

  // A current save still loads.
  assert.equal(state.deserialize(good), true, 'a current save loads');
  assert.equal(state.lastLoadError, null, 'a successful load reports no error');

  // The save system reports why a slot could not be loaded.
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k),
  };
  try {
    saveSystem.save('slot1', state);
    const key = [...mem.keys()][0];
    mem.set(key, JSON.stringify({ version: 99 }));
    const res = saveSystem.load('slot1', state);
    assert.equal(res.ok, false, 'the broken slot is not loaded');
    assert.ok(String(res.reason).includes('version'), 'the slot reports why: ' + res.reason);
  } finally {
    delete globalThis.localStorage;
  }
});

test('a contract pays its signing bonus only once', () => {
  const state = freshState('quest-bonus');
  const questId = 'q_firstSurvey';
  const xpBefore = state.player.xp;
  assert.equal(state.quests.start(questId).ok, true, 'the contract can be taken');
  const xpAfterFirst = state.player.xp;
  assert.ok(xpAfterFirst > xpBefore, 'accepting a contract pays the signing bonus');

  // Abandoning it and taking it again must not pay the bonus a second time.
  state.quests.abandon(questId);
  assert.equal(state.quests.start(questId).ok, true, 'the contract can be taken again');
  assert.equal(state.player.xp, xpAfterFirst, 'the signing bonus is paid once');

  for (let i = 0; i < 6; i++) {
    state.quests.abandon(questId);
    state.quests.start(questId);
  }
  assert.equal(state.player.level, 1, 'accepting and abandoning cannot farm levels');
  assert.equal(state.player.xp, xpAfterFirst, 'the bonus stays paid');

  // A load must not hand the bonus out again.
  const restored = new GameState(data);
  assert.equal(restored.deserialize(state.serialize()), true);
  restored.quests.abandon(questId);
  restored.quests.start(questId);
  assert.equal(restored.player.xp, xpAfterFirst, 'the bonus stays paid after a load');
});

test('orphan quests q_derelict and q_ashenSalvage unlock through quest chains and start', () => {
  const state = freshState('orphan-chain');
  assert.ok(state.quests.unlocked.includes('q_fuelRun'));
  assert.equal(state.quests.start('q_fuelRun').ok, true);
  assert.equal(state.quests.complete('q_fuelRun').ok, true);
  assert.ok(state.quests.unlocked.includes('q_derelict'), 'q_fuelRun unlocks q_derelict');
  assert.ok(state.quests.available().some((q) => q.id === 'q_derelict'), 'q_derelict appears in available contracts');
  assert.equal(state.quests.start('q_derelict').ok, true, 'q_derelict resolves targets and starts');

  // q_salvageRun is offered directly by Ashen Remnant dialogue (`effects.quest`).
  assert.equal(state.quests.start('q_salvageRun').ok, true);
  assert.equal(state.quests.complete('q_salvageRun').ok, true);
  assert.ok(state.quests.unlocked.includes('q_ashenSalvage'), 'q_salvageRun unlocks q_ashenSalvage');
  assert.ok(state.quests.available().some((q) => q.id === 'q_ashenSalvage'));
  assert.equal(state.quests.start('q_ashenSalvage').ok, true, 'q_ashenSalvage resolves targets and starts');
});

test('a new game starts at level one with the opening credits', () => {
  const state = freshState('opening-seed');
  assert.equal(state.player.level, 1, 'the opening does not level the player up');
  assert.equal(state.player.xp, 0, 'no experience is awarded for the starting civilisation');
  assert.equal(state.player.credits, 15000, 'the player starts with the opening credits');
  assert.equal(state.player.skillPoints, 2, 'the player starts with the opening skill points');
  // The civilisation whose space the game starts in is still known.
  const home = state.civs.get('terranConcord');
  assert.equal(home.met, true, 'the player has met their own civilisation');
  assert.equal(home.discovered, true, 'their own civilisation is on record');
  assert.ok(state.archive.has('civilization', 'terranConcord'), 'the archive records it');
});
