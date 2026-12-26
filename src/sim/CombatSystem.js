/**
 * Lightweight combat system: hostile drones, pirate ships and ancient
 * automatons. Combat is deliberately a minority activity - it exists to make
 * risk real, not to carry the game.
 *
 * Archetypes live in data/hostiles.json. Entity positions are plain {x,y,z}
 * so the simulation stays renderer-agnostic.
 */
import { Rng, hashString } from '../core/Random.js';

const FALLBACK = {
  pirate: { id: 'pirate', hp: 90, shield: 30, damage: 9, speed: 150, bounty: 900, color: '#ff6b6b', weaponRange: 700, approach: 260, fireInterval: 1.4, salvage: ['iron', 'nickel'], reputationHit: null },
};

/** A combat entity is only usable if it is an object that carries a position. */
function isEntity(entity) {
  return !!entity && typeof entity === 'object' && !!entity.position && typeof entity.position === 'object';
}

/**
 * Copy an entity without the fields the renderer owns (anything prefixed with
 * `_`, such as a hostile's mesh). Persisting one would write a whole Three.js
 * object graph into the save and hand back a position-less stub on load.
 */
function persistent(entity) {
  const out = {};
  for (const [key, value] of Object.entries(entity)) {
    if (!key.startsWith('_')) out[key] = value;
  }
  return out;
}

export class CombatSystem {
  constructor(state) {
    this.state = state;
    /** @type {Array<object>} */
    this.hostiles = [];
    /** @type {Array<object>} wrecks waiting to be scooped */
    this.wrecks = [];
    /** @type {Array<object>} in-flight hostile bolts (plain positions/velocities) */
    this.projectiles = [];
    this._idCounter = 0;
    this._projCounter = 0;
    this.disengageRange = 2400;
    this.stationSafeRadius = 520;
    this.gracePeriod = 35;
    this.graceRemaining = this.gracePeriod;
    this.encounterClock = 0;
    this._encounterSystemId = null;
    this._encountersRolled = 0;
  }

  get templates() {
    return this.state.data.hostiles?.hostiles ?? FALLBACK;
  }

  template(kind) {
    return this.templates[kind] ?? this.templates.pirate ?? FALLBACK.pirate;
  }

  get inCombat() {
    return this.hostiles.length > 0;
  }

  /** Spawn hostiles near the player. */
  spawn(count = 2, type = null) {
    const rng = new Rng((this.state.galaxy.seed ^ hashString(String(this.state.clock.stardate))) >>> 0);
    const system = this.state.location.system;
    let kind = type;
    if (!kind) {
      kind = this.pickEncounterKind(system, rng) ?? 'pirate';
    }
    const tpl = this.template(kind);
    const playerPos = this.state.location.position ?? { x: 0, y: 0, z: 0 };
    for (let i = 0; i < count; i++) {
      const hp = Math.round(tpl.hp * rng.float(0.85, 1.2));
      this.hostiles.push({
        id: `h_${this._idCounter++}`,
        kind: tpl.id,
        nameKey: `content.hostile.${tpl.id}.name`,
        name: tpl.id,
        hp,
        maxHp: hp,
        shield: Math.round(tpl.shield * rng.float(0.8, 1.2)),
        maxShield: Math.round(tpl.shield),
        damage: tpl.damage,
        speed: tpl.speed,
        bounty: tpl.bounty,
        color: tpl.color,
        weaponRange: tpl.weaponRange ?? 700,
        approach: tpl.approach ?? 260,
        fireInterval: tpl.fireInterval ?? 1.4,
        salvage: tpl.salvage ?? ['iron'],
        reputationHit: tpl.reputationHit ?? null,
        position: {
          x: playerPos.x + rng.float(-400, 400),
          y: playerPos.y + rng.float(-150, 150),
          z: playerPos.z + rng.float(-400, 400),
        },
        velocity: { x: 0, y: 0, z: 0 },
        fireCooldown: rng.float(0.5, 2),
        alive: true,
      });
    }
    this.state.bus.emit('combat:started', { count });
    return this.hostiles.slice(-count);
  }

  clear() {
    this.hostiles = [];
    this.projectiles = [];
    this.encounterClock = 0;
    this.state.bus.emit('combat:ended', {});
  }

  /** Grant post-jump / post-load protection from ambient encounters. */
  enterGrace(seconds = this.gracePeriod) {
    this.graceRemaining = Math.max(this.graceRemaining ?? 0, seconds);
    this.encounterClock = 0;
  }

  /** Combined 0..1 risk from system danger, region hazard and local reputation. */
  encounterRisk(system = this.state.location.system) {
    if (!system) return 0;
    const region = this.state.galaxy?.regions?.find((r) => r.id === system.regionId);
    const sysDanger = Math.max(0, Math.min(1, system.danger ?? 0.3));
    const regDanger = Math.max(0, Math.min(1, region?.hazard ?? 0.4));
    let risk = sysDanger * 0.55 + regDanger * 0.45;
    if (system.regionId === 'unknownRegions') risk = Math.max(risk, 0.85);
    if (system.civId) {
      const rep = this.state.civs?.get(system.civId)?.reputation ?? 0;
      if (rep < -0.15) risk += Math.min(0.25, (-0.15 - rep) * 0.6);
      else if (rep > 0.4) risk -= 0.06;
    }
    return Math.max(0, Math.min(1, risk));
  }

  /** Mean seconds between ambient encounters (Infinity inside safety bubbles). */
  encounterInterval(system, { nearStation = false } = {}) {
    if (!system || nearStation) return Infinity;
    let interval = 210 - this.encounterRisk(system) * 155;
    if (system.civId) {
      const rep = this.state.civs?.get(system.civId)?.reputation ?? 0;
      if (rep < -0.15) interval *= 1 - Math.min(0.3, (-0.15 - rep) * 0.8);
    }
    return Math.max(30, interval);
  }

  /** Weighted archetype pool for a system; gated archetypes stay 0. */
  encounterWeights(system = this.state.location.system) {
    const weights = { pirate: 1, drone: 0.8, zealot: 0, ancient: 0 };
    const vhRep = this.state.civs?.get('vherrathi')?.reputation ?? 0;
    if (vhRep <= -0.4) weights.zealot = system?.civId === 'vherrathi' ? 4 : 1.5;
    const ruins = system?.ruins?.length ?? 0;
    if (system?.regionId === 'unknownRegions' || ruins >= 2) {
      weights.ancient = system?.regionId === 'unknownRegions' ? 2.5 : 1.2;
    }
    return weights;
  }

  pickEncounterKind(system, rng = new Rng(this.state.galaxy.seed)) {
    const weights = this.encounterWeights(system);
    const entries = Object.entries(weights).filter(([, w]) => w > 0);
    if (!entries.length) return null;
    const total = entries.reduce((s, [, w]) => s + w, 0);
    let roll = rng.float(0, total);
    for (const [kind, w] of entries) {
      roll -= w;
      if (roll <= 0) return kind;
    }
    return entries[entries.length - 1][0];
  }

  /**
   * Advance the ambient encounter timer. Deterministic for a given sequence
   * of dt steps, context flags and state seed. Returns the spawned ships or null.
   */
  updateEncounters(dt, { nearStation = false, system = this.state.location.system } = {}) {
    if (!system || !Number.isFinite(dt) || dt <= 0) return null;
    if (this._encounterSystemId !== system.id) {
      this._encounterSystemId = system.id;
      this.encounterClock = 0;
      this.graceRemaining = Math.max(this.graceRemaining, this.gracePeriod);
    }
    if (this.inCombat) {
      // Cool down from scratch after each fight so encounters never chain.
      this.encounterClock = 0;
      return null;
    }
    if (this.graceRemaining > 0) {
      this.graceRemaining = Math.max(0, this.graceRemaining - dt);
      return null;
    }
    if (nearStation || this.state.ship?.destroyed || this.state.events?.current) return null;
    const interval = this.encounterInterval(system, { nearStation });
    if (!Number.isFinite(interval)) return null;
    this.encounterClock += dt;
    if (this.encounterClock < interval) return null;
    this.encounterClock = 0;
    const n = this._encountersRolled++;
    const rng = new Rng((this.state.galaxy.seed ^ hashString(`${system.id}:enc:${n}`)) >>> 0);
    const kind = this.pickEncounterKind(system, rng);
    if (!kind) return null;
    const count = kind === 'ancient' ? 1 : rng.int(1, this.encounterRisk(system) > 0.65 ? 3 : 2);
    return this.spawn(count, kind);
  }

  /** Player fires at the nearest hostile in front. Returns hit info. */
  playerFire(targetId = null) {
    const weapon = this.state.shipSystem.installed('weapon');
    const stats = this.state.shipSystem.stats;
    if (!weapon || stats.damage <= 0) return { ok: false, reason: 'No weapon', reasonKey: 'combat.noWeapon' };
    const target = targetId
      ? this.hostiles.find((h) => h.id === targetId)
      : this.hostiles[0];
    if (!target) return { ok: false, reason: 'No target', reasonKey: 'combat.noTarget' };

    const playerPos = this.state.location.position;
    if (playerPos && (stats.weaponRange ?? 0) > 0) {
      const dist = Math.hypot(
        target.position.x - playerPos.x,
        target.position.y - playerPos.y,
        target.position.z - playerPos.z
      );
      if (dist > stats.weaponRange) {
        return { ok: false, reason: 'Out of weapon range', reasonKey: 'combat.outOfRange' };
      }
    }

    const rng = new Rng((this.state.galaxy.seed ^ hashString(target.id + this.state.clock.stardate)) >>> 0);
    const crit = this.state.tech.capabilities().includes('probabilityWeapons') && rng.chance(0.25);
    const damage = stats.damage * rng.float(0.85, 1.15) * (crit ? 2 : 1);
    let remaining = damage;
    let hitShield = false;
    if (target.shield > 0) {
      const absorbed = Math.min(target.shield, remaining);
      target.shield -= absorbed;
      remaining -= absorbed;
      hitShield = absorbed > 0;
    }
    target.hp -= remaining;
    this.state.bus.emit('combat:hit', {
      targetId: target.id, damage, shield: hitShield && remaining <= 0, hull: remaining > 0,
    });
    if (target.hp <= 0) this._destroy(target);
    return { ok: true, damage, crit, target: target.id, shieldHit: hitShield };
  }

  _destroy(target) {
    target.alive = false;
    this.hostiles = this.hostiles.filter((h) => h.id !== target.id);
    this.state.player.credits += target.bounty;
    this.state.addXp(150 + target.bounty / 10);
    this.state.stats.hostilesDestroyed = (this.state.stats.hostilesDestroyed ?? 0) + 1;
    const rng = new Rng(hashString(target.id) ^ this.state.galaxy.seed);
    const salvageId = rng.pick(target.salvage?.length ? target.salvage : ['iron']);
    const qty = rng.int(15, 70);
    this.wrecks.push({
      id: `w_${target.id}`,
      resource: salvageId,
      qty,
      position: { ...target.position },
    });
    this.state.bus.emit('wreck:spawned', { id: `w_${target.id}`, resource: salvageId, qty });
    if (target.reputationHit?.civId) {
      this.state.civs.adjustReputation(target.reputationHit.civId, target.reputationHit.amount);
    }
    this.state.bus.emit('hostile:destroyed', { id: target.id, bounty: target.bounty, kind: target.kind });
    if (!this.hostiles.length) this.state.bus.emit('combat:ended', {});
  }

  /** Scoop a wreck into cargo. */
  salvageWreck(wreckId) {
    const w = this.wrecks.find((x) => x.id === wreckId);
    if (!w) return { ok: false, reasonKey: 'combat.noWreck' };
    const salvageBonus = this.state.skills.getEffects().bonuses?.salvage ?? 0;
    const amount = Math.max(1, Math.round(w.qty * (1 + salvageBonus)));
    const stored = this.state.resources.add(w.resource, amount);
    this.wrecks = this.wrecks.filter((x) => x.id !== wreckId);
    this.state.bus.emit('wreck:salvaged', { id: wreckId, resource: w.resource, qty: stored });
    return { ok: true, resource: w.resource, qty: stored };
  }

  salvageNearest(maxDist = 120) {
    const pos = this.state.location.position ?? { x: 0, y: 0, z: 0 };
    let best = null;
    let bestD = maxDist;
    for (const w of this.wrecks) {
      const d = Math.hypot(w.position.x - pos.x, w.position.y - pos.y, w.position.z - pos.z);
      if (d < bestD) { best = w; bestD = d; }
    }
    if (!best) return { ok: false, reasonKey: 'combat.noWreck' };
    return this.salvageWreck(best.id);
  }

  /** Advance combat: hostiles approach, fire visible bolts and bolts fly. */
  update(dt) {
    if (!this.hostiles.length && !this.projectiles.length) return;
    const hadHostiles = this.hostiles.length > 0;
    const playerPos = this.state.location.position ?? { x: 0, y: 0, z: 0 };
    const hazardResist = this.state.shipSystem.stats.hazardResist ?? 1;
    const still = [];
    for (const h of this.hostiles) {
      const dx = playerPos.x - h.position.x;
      const dy = playerPos.y - h.position.y;
      const dz = playerPos.z - h.position.z;
      const dist = Math.max(1, Math.hypot(dx, dy, dz));
      if (dist > this.disengageRange) {
        this.state.bus.emit('combat:escaped', { id: h.id });
        continue;
      }
      const approach = h.approach ?? 260;
      if (dist > approach) {
        const k = (h.speed * dt) / dist;
        h.position.x += dx * k;
        h.position.y += dy * k;
        h.position.z += dz * k;
      }
      h.fireCooldown -= dt;
      const range = h.weaponRange ?? 700;
      if (h.fireCooldown <= 0 && dist < range) {
        h.fireCooldown = h.fireInterval ?? 1.4;
        const dmg = h.damage / Math.max(0.4, hazardResist * 0.8);
        const speed = 520;
        const shot = {
          id: `p_${this._projCounter++}`,
          owner: h.id,
          kind: h.kind,
          color: h.color,
          position: { x: h.position.x, y: h.position.y, z: h.position.z },
          velocity: { x: (dx / dist) * speed, y: (dy / dist) * speed, z: (dz / dist) * speed },
          damage: dmg,
          life: 3.2,
          maxDist: range * 1.4,
          travelled: 0,
        };
        this.projectiles.push(shot);
        this.state.bus.emit('combat:enemyShot', { id: shot.id, owner: h.id, kind: h.kind });
      }
      still.push(h);
    }
    this.hostiles = still;
    if (hadHostiles && !this.hostiles.length) this.state.bus.emit('combat:ended', {});

    // Advance hostile bolts; damage is applied only on actual impact.
    const flying = [];
    for (const p of this.projectiles) {
      const ox = p.position.x, oy = p.position.y, oz = p.position.z;
      const nx = ox + p.velocity.x * dt, ny = oy + p.velocity.y * dt, nz = oz + p.velocity.z * dt;
      p.position = { x: nx, y: ny, z: nz };
      p.travelled += Math.hypot(p.velocity.x, p.velocity.y, p.velocity.z) * dt;
      p.life -= dt;
      // Closest point on segment [old, new] to the player ship avoids tunnelling.
      const sx = nx - ox, sy = ny - oy, sz = nz - oz;
      const len2 = sx * sx + sy * sy + sz * sz || 1;
      const t = Math.max(0, Math.min(1,
        ((playerPos.x - ox) * sx + (playerPos.y - oy) * sy + (playerPos.z - oz) * sz) / len2));
      const cx = ox + sx * t, cy = oy + sy * t, cz = oz + sz * t;
      const hitDist = Math.hypot(playerPos.x - cx, playerPos.y - cy, playerPos.z - cz);
      if (hitDist < 15) {
        this.state.ship.applyDamage(p.damage);
        this.state.bus.emit('combat:playerHit', { damage: p.damage, hull: this.state.ship.hull, shield: this.state.ship.shield });
        continue;
      }
      if (p.life <= 0 || p.travelled > p.maxDist) continue;
      flying.push(p);
    }
    this.projectiles = flying;
  }

  /** Remove every hostile, projectile and wreck, and restart the id counter. */
  reset() {
    this.hostiles = [];
    this.wrecks = [];
    this.projectiles = [];
    this._idCounter = 0;
    this._projCounter = 0;
    this.encounterClock = 0;
    this.graceRemaining = this.gracePeriod;
    this._encounterSystemId = null;
  }

  serialize() {
    return {
      hostiles: this.hostiles.map(persistent),
      wrecks: this.wrecks.map(persistent),
      nextId: this._idCounter,
    };
  }

  deserialize(data) {
    // Strip on load as well: a save written by an older build can still carry
    // meshes, and an entry without a position would break the frame loop.
    this.hostiles = (data?.hostiles ?? []).filter(isEntity).map(persistent);
    this.wrecks = (data?.wrecks ?? []).filter(isEntity).map(persistent);
    this.projectiles = [];
    this.encounterClock = 0;
    this.graceRemaining = this.gracePeriod;
    this._encounterSystemId = null;
    // Ids must stay unique after a load (wrecks are named after their
    // hostile): take the saved counter, but never start below what the
    // restored hostiles already use.
    let nextId = Number.isInteger(data?.nextId) ? data.nextId : 0;
    for (const hostile of this.hostiles) {
      const n = Number(String(hostile.id).replace(/^h_/, ''));
      if (Number.isInteger(n)) nextId = Math.max(nextId, n + 1);
    }
    this._idCounter = nextId;
  }
}
