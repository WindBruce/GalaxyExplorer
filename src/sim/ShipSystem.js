/**
 * Ship system: modular stats, installation, damage, power budgeting.
 *
 * Derived stats = sum of installed module stats, modified multiplicatively by
 * skill tree statMods and flat additions, plus module bonuses. Everything is
 * recomputed from scratch whenever the loadout changes, which keeps the
 * system trivially serialisable (only module ids + hull/shield/fuel).
 */

/** Primary stat produced by each slot. */
export const SLOT_PRIMARY_STAT = {
  engine: 'thrust',
  ftl: 'jumpRange',
  power: 'powerOutput',
  shield: 'shield',
  armor: 'hull',
  weapon: 'damage',
  cargo: 'cargoCapacity',
  mining: 'miningYield',
  scanner: 'scanRange',
  archaeology: 'analysis',
  lab: 'research',
  lifesupport: 'hazardResist',
  drone: 'drones',
  ai: 'automation',
};

export const SLOTS = Object.keys(SLOT_PRIMARY_STAT);

/** Module stats that act as multipliers (1 = baseline, 1.4 = +40%) on parent stats. */
export const ASSIST_STATS = new Set([
  'miningAssist', 'scanAssist', 'combatAssist',
  'researchAssist', 'translationAssist', 'archAssist',
]);

export const DEFAULT_LOADOUT = {
  engine: 'eng_chem',
  ftl: 'ftl_t1',
  power: 'pwr_fusion',
  shield: 'shd_t1',
  armor: 'arm_t1',
  weapon: 'wpn_none',
  cargo: 'cargo_t1',
  mining: 'min_t1',
  scanner: 'scan_t1',
  archaeology: 'arch_t1',
  lab: 'lab_t1',
  lifesupport: 'ls_t1',
  drone: 'drone_none',
  ai: 'ai_none',
};

export class ShipSystem {
  /** @param {import('./GameState.js').GameState} state */
  constructor(state) {
    this.state = state;
    this.stats = {};
    this.recompute();
  }

  get moduleData() {
    return this.state.data.shipModules;
  }

  /** All module definitions keyed by id. */
  allModules() {
    const out = {};
    for (const [slot, list] of Object.entries(this.moduleData)) {
      for (const m of list) out[m.id] = { ...m, slot };
    }
    return out;
  }

  getModule(id) {
    return this.allModules()[id] ?? null;
  }

  installed(slot) {
    return this.getModule(this.state.ship.modules[slot] ?? '') ?? null;
  }

  /** Install a module into its slot, refunding nothing. */
  install(moduleId) {
    const mod = this.getModule(moduleId);
    if (!mod) return { ok: false, reason: 'Unknown module', reasonKey: 'sim.unknownModule' };
    const tech = this.state.tech;
    if (mod.requiresTech && !tech.has(mod.requiresTech)) {
      return {
        ok: false,
        reason: `Requires technology: ${tech.nameOf(mod.requiresTech)}`,
        reasonKey: 'ship.requiresTech',
        reasonVars: { name: tech.nameOf(mod.requiresTech) },
      };
    }
    const prev = this.installed(mod.slot);
    if (prev && prev.tier > 0 && mod.cost?.credits > 0 && !this.state.resources.canAfford(mod.cost.resources ?? {})) {
      return { ok: false, reason: 'Insufficient resources', reasonKey: 'ship.cannotAfford' };
    }
    if (prev && prev.tier > 0) {
      // Sell back the old module for 40% of its credit cost.
      this.state.player.credits += Math.floor((prev.cost?.credits ?? 0) * 0.4);
    }
    if (mod.cost?.credits > 0) {
      this.state.player.credits -= mod.cost.credits;
      for (const [res, qty] of Object.entries(mod.cost.resources ?? {})) {
        this.state.resources.remove(res, qty);
      }
    }
    this.state.ship.modules[mod.slot] = moduleId;
    this.recompute();
    return { ok: true, module: mod };
  }

  uninstall(slot) {
    const mod = this.installed(slot);
    if (!mod || mod.tier === 0) return { ok: false, reason: 'Nothing to remove', reasonKey: 'sim.nothingToRemove' };
    const base = this.moduleData[slot]?.find((m) => m.tier === 1);
    this.state.ship.modules[slot] = base?.id ?? mod.id;
    this.state.player.credits += Math.floor((mod.cost?.credits ?? 0) * 0.25);
    this.recompute();
    return { ok: true };
  }

  /** Recompute every derived stat. */
  recompute() {
    const all = this.allModules();
    const mods = {};
    for (const slot of SLOTS) {
      const id = this.state.ship.modules[slot];
      if (!id) continue;
      const m = all[id];
      if (m) mods[slot] = m;
    }

    const s = {
      thrust: 0, jumpRange: 0, jumpEfficiency: 1, chargeTime: 0,
      powerOutput: 0, powerDraw: 0,
      shield: 0, shieldRegen: 0, hull: 0, hullRegen: 0,
      damage: 0, fireRate: 0, weaponRange: 0,
      cargoCapacity: 0, miningYield: 1, miningRate: 1,
      scanRange: 1, scanResolution: 1, anomalySense: 1,
      analysis: 1, translation: 1, excavation: 1,
      research: 1, xenobiology: 1, aiAssist: 1, automation: 0,
      hazardResist: 1, drones: 0, mass: 0, burnEfficiency: 0,
      miningAssist: 1, scanAssist: 1, combatAssist: 1,
      researchAssist: 1, translationAssist: 1, archAssist: 1,
    };

    // Module data uses compact stat names that collide between slots
    // (scanner `range` vs weapon `range`, shield `regen` vs armour `regen`),
    // so aliases are resolved per slot.
    const SLOT_STAT_ALIAS = {
      cargo: { capacity: 'cargoCapacity' },
      power: { output: 'powerOutput' },
      scanner: { range: 'scanRange', resolution: 'scanResolution' },
      weapon: { range: 'weaponRange', rate: 'fireRate' },
      mining: { yield: 'miningYield', rate: 'miningRate' },
      shield: { regen: 'shieldRegen' },
      armor: { regen: 'hullRegen' },
      lifesupport: { crew: 'drones' },
    };

    const xenotech = this.state.tech.capabilities().includes('xenotechIntegration');
    const techPack = this.state.data.technologies ?? {};
    for (const [slot, m] of Object.entries(mods)) {
      const alias = SLOT_STAT_ALIAS[slot] ?? {};
      for (const [rawKey, v] of Object.entries(m.stats ?? {})) {
        const k = alias[rawKey] ?? rawKey;
        if (ASSIST_STATS.has(k)) s[k] *= v;
        else if (k in s) s[k] += v;
      }
      s.mass += m.mass ?? 0;
      // Xenotech integration adapts alien modules to human power busses.
      const isAlien = m.id.includes('ancient')
        || String(m.requiresTech ?? '').startsWith('unk_')
        || techPack[m.requiresTech]?.category === 'unknown';
      s.powerDraw += (m.powerDraw ?? 0) * (xenotech && isAlien ? 0.8 : 1);
    }

    // `chargeTime`, `burnEfficiency` and `automation` are single-slot ratings
    // rather than stacked sums; default when no slot supplies them.
    if (s.chargeTime <= 0) s.chargeTime = 6;
    if (s.burnEfficiency <= 0) s.burnEfficiency = 1;

    // Module assists multiply their parent derived stats.
    s.miningYield *= s.miningAssist;
    s.damage *= s.combatAssist;
    s.research *= s.researchAssist;
    s.translation *= s.translationAssist;
    s.analysis *= s.archAssist;
    // Drone bays and life-support crew both add hands for extraction work.
    s.miningRate *= 1 + 0.04 * s.drones;

    // Skill tree modifiers.
    const skill = this.state.skills.getEffects();
    for (const [k, mult] of Object.entries(skill.statMods ?? {})) {
      if (k === 'cargoCapacity' || k === 'shield' || k === 'hull') s[k] *= 1 + mult;
      else if (k === 'powerOutput') s[k] *= 1 + mult;
      else if (k === 'jumpRange' || k === 'jumpEfficiency') s[k] *= 1 + mult;
      else if (k === 'scanRange' || k === 'scanResolution' || k === 'anomalySense') s[k] *= 1 + mult;
      else if (k === 'thrust') s[k] *= 1 + mult;
    }
    for (const [k, flat] of Object.entries(skill.flat ?? {})) {
      if (k in s) s[k] += flat;
    }
    const b = skill.bonuses ?? {};
    if (b.miningYield) s.miningYield *= 1 + b.miningYield;
    if (b.miningRate) s.miningRate *= 1 + b.miningRate;
    if (b.research) s.research *= 1 + b.research;
    if (b.xenobiology) s.xenobiology *= 1 + b.xenobiology;
    if (b.analysis) s.analysis *= 1 + b.analysis;
    if (b.translation) s.translation *= 1 + b.translation;
    if (b.hazardResist) s.hazardResist *= 1 + b.hazardResist;
    if (b.combat) s.damage *= 1 + b.combat;
    if (b.repair) s.hullRegen += b.repair;
    if (b.powerEfficiency) s.powerDraw *= 1 - Math.min(0.5, b.powerEfficiency);
    if (b.aiAssist) s.aiAssist *= 1 + b.aiAssist;

    // Technology modifiers (capabilities); overdrive is granted by skills.
    const caps = this.state.tech.capabilities();
    if (caps.includes('fastLearning')) s.research *= 1.15;
    if (caps.includes('overdrive') || (skill.capabilities ?? []).includes('overdrive')) s.thrust *= 1.15;
    if (caps.includes('gateConstruction')) s.jumpRange *= 1.5;
    if (caps.includes('quantumScanning')) s.scanRange *= 3;
    if (caps.includes('gravityModelling')) s.jumpEfficiency *= 1.25;

    // Clamp power draw to output for display purposes.
    s.powerAvailable = Math.max(0, s.powerOutput - s.powerDraw);
    s.powerRatio = s.powerOutput > 0 ? s.powerAvailable / s.powerOutput : 0;
    s.overloaded = s.powerDraw > s.powerOutput;
    if (s.overloaded) {
      // Systems brown out proportionally.
      const scale = s.powerOutput / Math.max(1, s.powerDraw);
      s.shield *= 0.5 + 0.5 * scale;
      s.thrust *= 0.5 + 0.5 * scale;
    }

    this.stats = s;
    // Keep hull/shield maxima in sync with derived stats.
    const ship = this.state.ship;
    ship.maxHull = Math.round(s.hull);
    ship.maxShield = Math.round(s.shield);
    ship.maxFuel = 100 + Math.round(s.jumpRange * 0.4);
    ship.cargoCapacity = Math.round(s.cargoCapacity * (1 + (b.cargo ?? 0)));
    ship.hull = Math.min(ship.hull, ship.maxHull);
    ship.shield = Math.min(ship.shield, ship.maxShield);
    ship.fuel = Math.min(ship.fuel, ship.maxFuel);
    return s;
  }

  /** Fuel cost in units for a jump of `ly` light years. */
  jumpFuelCost(distanceLy) {
    const eff = Math.max(0.2, this.stats.jumpEfficiency) * Math.max(0.25, this.stats.burnEfficiency);
    const base = 2 + Math.pow(Math.max(0, distanceLy), 0.82) * 0.055;
    const saving = Math.min(0.5, this.state.skills.getEffects().bonuses?.fuelSaving ?? 0);
    return Math.max(1, Math.ceil((base / eff) * (1 - saving)));
  }

  /** Maximum jump distance given current fuel. */
  maxJumpDistance() {
    const eff = Math.max(0.2, this.stats.jumpEfficiency) * Math.max(0.25, this.stats.burnEfficiency);
    const fuel = this.state.ship.fuel;
    const effectiveFuel = fuel * eff;
    return Math.max(0, Math.pow(Math.max(0, (effectiveFuel - 2) / 0.055), 1 / 0.82));
  }

  /** Seconds a full orbital scan takes, from assists, resolution and scan skills. */
  scanDuration() {
    const bonuses = this.state.skills.getEffects().bonuses ?? {};
    const quantum = this.state.tech.capabilities().includes('quantumScanning') ? 1.5 : 1;
    const factor = Math.max(0.2, this.stats.scanAssist)
      * (1 + 0.08 * Math.max(0, this.stats.scanResolution - 1))
      * (1 + (bonuses.scanSpeed ?? 0))
      * quantum;
    return 1.6 / factor;
  }

  /** Bolts per trigger pull (burstFire technology fires a three-bolt volley). */
  burstShotsPerTrigger() {
    return this.state.tech.capabilities().includes('burstFire') ? 3 : 1;
  }

  /** Planet landing proximity multiplier (gravity modelling widens it). */
  landingRangeFactor() {
    return this.state.tech.capabilities().includes('gravityModelling') ? 1.5 : 1;
  }

  /** Seconds between asteroid extraction ticks in space. */
  miningInterval() {
    return 0.55 / Math.max(0.2, this.stats.miningRate);
  }

  /** Seconds between surface node extraction ticks (excavation gear speeds it up). */
  surfaceExtractInterval() {
    return 0.5 / Math.max(0.2, this.stats.miningRate * this.stats.excavation);
  }

  /** Surface node yield multiplier (excavation gear improves recovery per cycle). */
  surfaceYield() {
    return this.stats.miningYield * (0.8 + 0.2 * this.stats.excavation);
  }

  applyDamage(amount, type = 'kinetic') {
    const ship = this.state.ship;
    let remaining = amount;
    if (ship.shield > 0) {
      const absorbed = Math.min(ship.shield, remaining);
      ship.shield -= absorbed;
      remaining -= absorbed;
    }
    if (remaining > 0) ship.hull = Math.max(0, ship.hull - remaining);
    if (ship.hull <= 0 && !ship.destroyed) {
      ship.destroyed = true;
      const lost = this.state.resources.jettison(0.4);
      this.state.bus.emit('ship:destroyed', { lost });
    }
    return { hullDamage: amount - Math.max(0, remaining), shieldDamage: amount - remaining };
  }

  repair(amount) {
    const ship = this.state.ship;
    const before = ship.hull;
    ship.hull = Math.min(ship.maxHull, ship.hull + amount);
    return ship.hull - before;
  }

  recharge(dt) {
    const ship = this.state.ship;
    if (ship.shield < ship.maxShield) {
      ship.shield = Math.min(ship.maxShield, ship.shield + this.stats.shieldRegen * dt);
    }
    if (ship.hull < ship.maxHull && this.stats.hullRegen > 0) {
      ship.hull = Math.min(ship.maxHull, ship.hull + this.stats.hullRegen * dt);
    }
  }

  /** Loadout summary for the UI. */
  loadoutSummary() {
    const out = [];
    for (const slot of SLOTS) {
      const m = this.installed(slot);
      out.push({ slot, module: m });
    }
    return out;
  }
}
