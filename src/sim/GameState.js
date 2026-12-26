/**
 * GameState: the single authoritative container for all persistent player
 * and world-progress state. Systems are attached here and read/write through
 * it, which keeps serialisation trivial and prevents circular dependencies.
 */
import { GameClock } from '../core/Time.js';
import { bus as globalBus } from '../core/EventBus.js';
import { createGalaxy } from '../world/GalaxyGenerator.js';
import { ShipSystem, DEFAULT_LOADOUT } from './ShipSystem.js';
import { ResourceSystem } from './ResourceSystem.js';
import { SkillSystem } from './SkillSystem.js';
import { TechSystem } from './TechSystem.js';
import { ArchaeologySystem } from './ArchaeologySystem.js';
import { CivilizationSystem } from './CivilizationSystem.js';
import { QuestSystem } from './QuestSystem.js';
import { EventSystem } from './EventSystem.js';
import { ArchiveSystem } from './ArchiveSystem.js';
import { FTLSystem } from './FTLSystem.js';
import { CombatSystem } from './CombatSystem.js';

export const SAVE_VERSION = 3;

/**
 * Fresh-game defaults. The constructor and resetProgress() share them, so a
 * new game can never drift away from a freshly constructed state.
 */
function defaultPlayer() {
  return {
    name: 'Commander',
    level: 1,
    xp: 0,
    skillPoints: 2,
    credits: 15000,
    skills: [],
    playtime: 0,
  };
}

function defaultShip() {
  return {
    modules: { ...DEFAULT_LOADOUT },
    hull: 150,
    shield: 120,
    fuel: 100,
    maxHull: 150,
    maxShield: 120,
    maxFuel: 100,
    cargoCapacity: 120,
    destroyed: false,
  };
}

function defaultResearch() {
  return { points: 150, completed: [] };
}

function defaultStats() {
  return {
    systemsVisited: 0,
    planetsLanded: 0,
    ruinsFound: 0,
    artifactsFound: 0,
    artifactsAnalyzed: 0,
    hostilesDestroyed: 0,
    jumpsMade: 0,
    distanceTravelledLy: 0,
  };
}

function defaultLocation() {
  return {
    systemId: null,
    system: null,
    planetId: null,
    mode: 'space', // 'space' | 'surface'
    position: { x: 0, y: 0, z: 0 },
    landingSite: null,
  };
}

export class GameState {
  /**
   * @param {object} data data packs from DataLoader.loadAllData()
   */
  constructor(data) {
    this.data = data;
    // The global event bus is shared by every system and the UI layer.
    this.bus = globalBus;
    this.clock = new GameClock();
    // A new game restarts the timeline from here.
    this._startStardate = this.clock.stardate;
    this.galaxy = null;
    // Why the last load failed, so the UI can say more than "corrupt save".
    this.lastLoadError = null;

    this.player = defaultPlayer();

    this.ship = defaultShip();
    // Combat, surface hazards and narrative events all call
    // `state.ship.applyDamage(...)`; keep that working whichever system owns it.
    this.ship.applyDamage = (amount, type = 'kinetic') => this.shipSystem.applyDamage(amount, type);
    this.ship.repair = (amount) => this.shipSystem.repair(amount);

    this.location = defaultLocation();

    this.research = defaultResearch();
    this.techCapabilities = [];
    this.flags = {};
    this.equipment = {};
    this.stats = defaultStats();

    // Subsystems (order matters: they reference each other through `state`).
    this.skills = new SkillSystem(this);
    this.tech = new TechSystem(this);
    this.resources = new ResourceSystem(this);
    this.archive = new ArchiveSystem(this);
    this.archaeology = new ArchaeologySystem(this);
    this.civs = new CivilizationSystem(this);
    this.quests = new QuestSystem(this);
    this.events = new EventSystem(this);
    this.ftl = new FTLSystem(this);
    this.combat = new CombatSystem(this);
    this.shipSystem = new ShipSystem(this);
  }

  /**
   * Put every persistent progression field back to its fresh-game value.
   *
   * A new game used to keep the previous run's level, credits, modules,
   * research, archive, quests, statistics and hostiles. Everything is reset in
   * place - the same player and ship objects - so the UI and the scene keep
   * their references and no subsystem ends up wired to the event bus twice.
   */
  resetProgress() {
    Object.assign(this.player, defaultPlayer());
    Object.assign(this.ship, defaultShip());
    this.research = defaultResearch();
    this.techCapabilities = [];
    this.flags = {};
    this.equipment = {};
    this.stats = defaultStats();
    this.resources.amounts = {};
    Object.assign(this.location, defaultLocation());
    delete this.location.planet;
    this.clock.deserialize({ stardate: this._startStardate, elapsed: 0 });
    this.archive.reset();
    this.archaeology.reset();
    this.civs.reset();
    this.quests.reset();
    this.events.reset();
    this.combat.reset();
    this.ftl.resetCharge();
    this.shipSystem.recompute();
    return this;
  }

  /** Start a new game with the given galaxy seed. */
  newGame(seed = 'GalaxyExplorer', playerName = 'Commander') {
    // A new game starts from a clean slate: the previous run's progression
    // must not carry over into it.
    this.resetProgress();
    this.galaxy = createGalaxy(seed, this.data.regions);
    this.civs.assignPresence(this.galaxy);
    this.player.name = playerName;

    const home = this.galaxy.home;
    this.location.systemId = home.id;
    this.location.system = home;
    home.visited = true;
    home.discovered = true;

    // Opening resources and known content.
    this.resources.amounts = { iron: 60, silicon: 45, carbon: 30, hydrogen: 40 };
    this.research.points = 150;
    this.quests.unlock('q_firstSurvey');
    this.quests.unlock('q_hostileSpace');
    this.quests.unlock('q_fuelRun');

    this.archive.add('region', 'orionSpur', {
      name: 'Orion Spur',
      summary: this.data.regions.find((r) => r.id === 'orionSpur')?.desc ?? '',
      meta: { hazard: 0.15 },
    });
    this.archive.add('star', home.star.name, {
      name: home.star.name,
      summary: `${home.star.classLabel} (${home.star.spectral}), ${home.star.temp}K, ${home.star.mass.toFixed(2)} solar masses.`,
      meta: { classId: home.star.classId, systemId: home.id },
    });
    // The player starts in Concord space and already knows them: meeting
    // the people whose system you live in is not a discovery, so it must not
    // pay out experience or a free level.
    this.civs.meet('terranConcord', { reward: false });
    this.civs.discover('terranConcord', home.id, { reward: false });

    this.shipSystem.recompute();
    this.ship.hull = this.ship.maxHull;
    this.ship.shield = this.ship.maxShield;
    this.ship.fuel = this.ship.maxFuel;
    return this;
  }

  // ---- Progression -------------------------------------------------------

  xpForLevel(level) {
    return Math.round(120 * Math.pow(level, 1.55));
  }

  addXp(amount) {
    const xpBonus = this.skills?.getEffects().bonuses?.xp ?? 0;
    this.player.xp += Math.max(0, Math.round(amount * (1 + xpBonus)));
    let leveled = false;
    while (this.player.xp >= this.xpForLevel(this.player.level)) {
      this.player.xp -= this.xpForLevel(this.player.level);
      this.player.level += 1;
      this.player.skillPoints += 2;
      this.player.credits += 2500;
      leveled = true;
    }
    if (leveled) this.bus?.emit('player:levelup', { level: this.player.level });
    return leveled;
  }

  get xpProgress() {
    const need = this.xpForLevel(this.player.level);
    return { current: this.player.xp, need, pct: Math.min(1, this.player.xp / need) };
  }

  // ---- Convenience -------------------------------------------------------

  currentSystem() {
    return this.location.system;
  }

  currentPlanet() {
    const sys = this.location.system;
    if (!sys || !this.location.planetId) return null;
    return sys.planets.find((p) => p.id === this.location.planetId) ?? null;
  }

  /** Notify every system that the player has scanned a body. */
  markScanned(body, kind) {
    if (body && !body.scanned) {
      body.scanned = true;
      const stats = this.shipSystem.stats;
      const caps = this.tech.capabilities();
      const bonuses = this.skills.getEffects().bonuses ?? {};
      const xenoCapBonus = kind === 'planet' && body.life && caps.includes('xenobiology') ? 30 : 0;
      const xenobiology = kind === 'planet' && body.life ? (stats.xenobiology ?? 1) : 0;
      this.addXp(40 + Math.round(25 * xenobiology) + xenoCapBonus);
      if (kind === 'anomaly') {
        const base = 10 + 25 * Math.max(0, (stats.anomalySense ?? 1) - 1);
        const mult = (1 + (bonuses.anomalyResearch ?? 0)) * (caps.includes('quantumScanning') ? 1.5 : 1);
        this.research.points += Math.round(base * mult);
      }
      this.bus?.emit('scan:body', { bodyId: body.id, kind, name: body.name, systemId: this.location.systemId });
      if (kind === 'ruin') {
        const age = Number(body.ageGyr ?? 0);
        this.archive.add('ruin', body.id, {
          name: body.name,
          summary: body.description,
          meta: {
            civTag: body.civTag, era: body.era, size: body.size, ageGyr: body.ageGyr, systemId: this.location.systemId,
            ...(caps.includes('precisionDating') ? {
              preciseAgeGyr: Number(age.toFixed(6)),
              ageBandGyr: [Number(Math.max(0, age - 0.002).toFixed(4)), Number((age + 0.002).toFixed(4))],
            } : {}),
          },
        });
      } else if (kind === 'planet') {
        this.archive.add('planet', body.id, {
          name: body.name,
          summary: body.description,
          meta: {
            type: body.type, systemId: this.location.systemId,
            ...(xenobiology ? { xenobiologySurveyed: true } : {}),
          },
        });
      } else if (kind === 'station') {
        this.archive.add('anomaly', body.id, {
          name: body.name,
          summary: `${body.kind}${body.derelict ? ' (derelict)' : ''} orbiting at ${body.orbitAu.toFixed(2)} AU.`,
          meta: { systemId: this.location.systemId, derelict: body.derelict },
        });
      }
    } else if (body) {
      this.bus?.emit('scan:body', { bodyId: body.id, kind, name: body.name, systemId: this.location.systemId });
    }
  }

  /** Survey the current system (full scan). Returns null if it was already surveyed. */
  surveySystem() {
    const sys = this.location.system;
    if (!sys || sys.surveyed) return null;

    sys.surveyed = true;
    sys.discovered = true;
    for (const planet of sys.planets) planet.discovered = true;
    this.archive.add('star', sys.star.name, {
      name: sys.star.name,
      summary: `${sys.star.classLabel} (${sys.star.spectral}), ${sys.star.temp}K. ${sys.summary}`,
      meta: { classId: sys.star.classId, systemId: sys.id },
    });
    this.addXp(200);
    // Emit only after the world and archive are updated. Quest progress listens
    // to this event, so repeatedly opening the system map cannot farm surveys.
    this.bus?.emit('scan:system', { systemId: sys.id, regionId: sys.regionId, name: sys.name });
    return sys;
  }

  // ---- Save / load -------------------------------------------------------

  serialize() {
    return {
      version: SAVE_VERSION,
      savedAt: Date.now(),
      clock: this.clock.serialize(),
      player: this.player,
      ship: this.ship,
      location: {
        systemId: this.location.systemId,
        planetId: this.location.planetId,
        mode: this.location.mode,
        position: this.location.position,
      },
      research: this.research,
      techCapabilities: this.techCapabilities,
      flags: this.flags,
      equipment: this.equipment,
      stats: this.stats,
      galaxy: this.galaxy ? this.galaxy.serialize() : null,
      resources: { ...this.resources.amounts },
      skills: this.skills.unlocked,
      archive: this.archive.serialize(),
      archaeology: this.archaeology.serialize(),
      civs: this.civs.serialize(),
      quests: this.quests.serialize(),
      events: this.events.serialize(),
      combat: this.combat.serialize(),
    };
  }

  /**
   * Check a save before the running game is touched.
   *
   * Returns null when the save can be loaded, or the reason why it cannot.
   * The check runs first, so a broken save cannot leave the game half-loaded.
   */
  validateSave(save) {
    if (!save || typeof save !== 'object') return 'The save is empty';
    const version = Number(save.version);
    if (!Number.isFinite(version)) return 'The save has no version';
    if (version !== SAVE_VERSION) {
      return `The save is version ${version}, this build reads version ${SAVE_VERSION}`;
    }
    if (!save.player || typeof save.player !== 'object') return 'The save has no player state';
    if (!save.location || typeof save.location !== 'object') return 'The save has no location';
    if (typeof save.location.systemId !== 'string') return 'The save has no system';
    if (!save.galaxy || typeof save.galaxy !== 'object') return 'The save has no galaxy';
    if (save.galaxy.bookmarks !== undefined && !Array.isArray(save.galaxy.bookmarks)) {
      return 'The save has a broken bookmarks list';
    }
    const seed = save.galaxy.seed;
    if (typeof seed !== 'number' && typeof seed !== 'string') return 'The save has no galaxy seed';
    // The sections the state reads back have to have the shape it expects.
    const lists = ['skills', 'techCapabilities', 'archive', 'civs'];
    for (const key of lists) {
      if (save[key] !== undefined && !Array.isArray(save[key])) return `The save has a broken ${key} list`;
    }
    const sections = ['clock', 'research', 'stats', 'resources', 'flags', 'equipment', 'quests', 'events', 'combat', 'archaeology'];
    for (const key of sections) {
      const value = save[key];
      if (value === undefined) continue;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return `The save has a broken ${key} section`;
      }
    }
    return null;
  }

  deserialize(save) {
    this.lastLoadError = null;
    const problem = this.validateSave(save);
    if (problem) {
      this.lastLoadError = problem;
      console.error('[GameState] Refusing to load the save:', problem);
      return false;
    }
    try {
      // Rebuild the galaxy first: it is deterministic, and the system the save
      // points at has to exist in it before the running game is overwritten.
      const galaxy = createGalaxy(save.galaxy.seed, this.data.regions);
      const system = galaxy.getSystem(save.location.systemId);
      if (!system) {
        this.lastLoadError = 'The save points at a system that is not in this galaxy';
        console.error('[GameState] Refusing to load the save:', this.lastLoadError);
        return false;
      }

      this.clock.deserialize(save.clock);
      Object.assign(this.player, save.player ?? {});
      Object.assign(this.ship, save.ship ?? {});
      this.research = save.research ?? this.research;
      this.techCapabilities = save.techCapabilities ?? [];
      this.flags = save.flags ?? {};
      this.equipment = save.equipment ?? {};
      this.stats = { ...this.stats, ...(save.stats ?? {}) };
      this.resources.amounts = { ...(save.resources ?? {}) };
      this.player.skills = save.skills ?? [];
      this.archive.deserialize(save.archive);
      this.archaeology.deserialize(save.archaeology);
      this.civs.deserialize(save.civs);
      this.quests.deserialize(save.quests);
      this.events.deserialize(save.events);
      this.combat.deserialize(save.combat);

      // Install the rebuilt galaxy and restore the discovery state.
      this.galaxy = galaxy;
      this.civs.assignPresence(this.galaxy);
      for (const id of save.galaxy.discovered ?? []) {
        const s = this.galaxy.getSystem(id);
        if (s) s.discovered = true;
      }
      for (const id of save.galaxy.visited ?? []) {
        const s = this.galaxy.getSystem(id);
        if (s) s.visited = true;
      }
      for (const id of save.galaxy.surveyed ?? []) {
        const s = this.galaxy.getSystem(id);
        if (s) s.surveyed = true;
      }
      galaxy.bookmarks = new Set((save.galaxy.bookmarks ?? []).filter((id) => galaxy.getSystem(id)));
      this.location.systemId = system.id;
      this.location.system = system;
      this.location.planetId = save.location.planetId ?? null;
      this.location.mode = save.location.mode ?? 'space';
      this.location.position = save.location.position ?? { x: 0, y: 0, z: 0 };

      this.ftl.resetCharge();
      this.shipSystem.recompute();
      return true;
    } catch (err) {
      this.lastLoadError = String(err);
      console.error('[GameState] Failed to load save:', err);
      return false;
    }
  }
}
