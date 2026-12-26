/**
 * FTL travel: jump range, fuel economy, jump execution and arrival events.
 */

export class FTLSystem {
  constructor(state) {
    this.state = state;
    this.jumping = false;
    this.jumpProgress = 0;
    this.lastJump = null;
  }

  /** Can we jump from -> to? Returns a detailed result for the UI. */
  canJump(fromId, toId) {
    if (this.jumping) {
      return { ok: false, reason: 'Jump charging in progress', reasonKey: 'ftl.jumpCharging', distanceLy: 0, fuelCost: 0 };
    }
    const galaxy = this.state.galaxy;
    const shipSystem = this.state.shipSystem;
    if (fromId === toId) return { ok: false, reason: 'Already there', reasonKey: 'ftl.alreadyThere' };
    const distance = galaxy.distanceLy(fromId, toId);
    if (!isFinite(distance)) return { ok: false, reason: 'No route', reasonKey: 'ftl.noRoute' };
    const range = shipSystem.stats.jumpRange;
    const cost = shipSystem.jumpFuelCost(distance);
    const inRange = distance <= range;
    const relay = this.state.tech.capabilities().includes('matterRelay');
    const fuelLack = this.state.ship.fuel < cost && !relay;
    const ok = inRange && !fuelLack && !this.state.ship.destroyed;
    const relayUsed = inRange && ok && this.state.ship.fuel < cost;
    const result = {
      ok,
      reason: !ok
        ? (!inRange
          ? `Out of range (${Math.round(distance)} ly / ${Math.round(range)} ly)`
          : fuelLack
            ? `Insufficient fuel (${cost} needed, ${Math.floor(this.state.ship.fuel)} available)`
            : this.state.ship.destroyed ? 'Ship destroyed' : null)
        : null,
      // Machine-readable mirror of `reason`, so the UI can localise it.
      reasonKey: !ok
        ? (!inRange ? 'ftl.outOfRange' : fuelLack ? 'ftl.noFuel' : this.state.ship.destroyed ? 'ftl.destroyed' : null)
        : null,
      reasonVars: !inRange
        ? { d: Math.round(distance), r: Math.round(range) }
        : fuelLack
          ? { need: cost, have: Math.floor(this.state.ship.fuel) }
          : {},
      distanceLy: distance,
      fuelCost: cost,
      inRange,
      matterRelay: relayUsed,
      fuelDeficit: relayUsed ? Math.max(0, cost - Math.floor(this.state.ship.fuel)) : 0,
      chargeTime: shipSystem.stats.chargeTime,
      fromId,
      toId,
    };
    return result;
  }

  /** Begin charging an FTL jump (fuel paid up front; refunded on cancel). */
  jump(toId) {
    return this.beginJump(toId);
  }

  beginJump(toId) {
    if (this.jumping) return { ok: false, reason: 'Jump charging in progress', reasonKey: 'ftl.jumpCharging' };
    const fromId = this.state.location.systemId;
    const check = this.canJump(fromId, toId);
    if (!check.ok) return check;
    const fuelSpent = Math.min(this.state.ship.fuel, check.fuelCost);
    this.state.ship.fuel -= fuelSpent;
    this._fuelSpent = fuelSpent;
    this._chargeDuration = Math.max(0.05, check.chargeTime || this.state.shipSystem.stats.chargeTime || 6);
    this._chargeTarget = toId;
    this.lastJump = check;
    this.jumping = true;
    this.jumpProgress = 0;
    this.state.bus.emit('ftl:start', { ...check, fuelSpent });
    return { ...check, fuelSpent };
  }

  /** Advance an active jump charge by dt seconds; arrives when it reaches 1. */
  updateCharge(dt) {
    if (!this.jumping || !this._chargeTarget) return { done: false, progress: 0 };
    this.jumpProgress = Math.min(1, this.jumpProgress + Math.max(0, dt) / this._chargeDuration);
    if (this.jumpProgress < 1) return { done: false, progress: this.jumpProgress };
    const targetId = this._chargeTarget;
    const check = this.lastJump;
    this.arrive(targetId);
    return { done: true, progress: 1, systemId: targetId, check };
  }

  /** Cancel an in-progress charge and refund the fuel spent up front. */
  cancelJump({ refund = true } = {}) {
    if (!this.jumping) return false;
    const spent = this._fuelSpent ?? 0;
    if (refund && spent > 0) {
      this.state.ship.fuel = Math.min(this.state.ship.maxFuel, this.state.ship.fuel + spent);
    }
    this.resetCharge();
    this.state.bus.emit('ftl:cancelled', { refunded: refund && spent > 0 });
    return true;
  }

  /** Reset transient charge state without touching fuel (load / new game). */
  resetCharge() {
    this.jumping = false;
    this.jumpProgress = 0;
    this._chargeTarget = null;
    this._chargeDuration = 0;
    this._fuelSpent = 0;
  }

  /** Called when the jump animation completes. */
  arrive(systemId) {
    if (this.lastJump?.matterRelay && this.lastJump.fuelDeficit > 0) {
      // Emergency matter relay: hull absorbs the missing fuel energy.
      this.state.ship.hull = Math.max(1, this.state.ship.hull - this.lastJump.fuelDeficit);
      this.state.bus.emit('ship:hullDamage', { amount: this.lastJump.fuelDeficit, source: 'matterRelay' });
    }
    this.resetCharge();
    this.state.location.systemId = systemId;
    const system = this.state.galaxy.getSystem(systemId);
    this.state.location.system = system;
    if (system && !system.visited) {
      system.visited = true;
      system.discovered = true;
      this.state.addXp(120);
      this.state.archive.add('region', system.regionId, {
        name: this.state.galaxy.regions.find((r) => r.id === system.regionId)?.name ?? system.regionId,
        summary: this.state.galaxy.regions.find((r) => r.id === system.regionId)?.desc ?? '',
        meta: { hazard: this.state.galaxy.regions.find((r) => r.id === system.regionId)?.hazard ?? 0 },
      });
    }
    this.state.bus.emit('travel:complete', { systemId, regionId: system?.regionId });
    return system;
  }

  /** Refuel at a station or by scooping a gas giant. */
  refuel(amount = 50, cost = 0) {
    const ship = this.state.ship;
    if (cost > 0 && this.state.player.credits < cost) {
      return { ok: false, reason: 'Not enough credits', reasonKey: 'ftl.notEnoughCredits' };
    }
    const before = ship.fuel;
    ship.fuel = Math.min(ship.maxFuel, ship.fuel + amount);
    if (cost > 0) this.state.player.credits -= cost;
    return { ok: true, amount: ship.fuel - before };
  }

  /**
   * Emergency tow back to the home system. Expensive, but better than drifting.
   */
  rescueTow() {
    const cost = 8000;
    if (this.state.player.credits < cost) {
      return { ok: false, reason: 'Cannot afford rescue', reasonKey: 'ftl.rescuePoor', reasonVars: { n: cost } };
    }
    this.state.player.credits -= cost;
    this.state.ship.fuel = Math.max(this.state.ship.fuel, this.state.ship.maxFuel * 0.35);
    this.state.ship.destroyed = false;
    const home = this.state.galaxy.home;
    this.state.location.systemId = home.id;
    this.state.location.system = home;
    this.state.combat.clear();
    this.state.bus.emit('ftl:rescue', { cost, systemId: home.id });
    return { ok: true, cost, systemId: home.id };
  }

  /** Fuel price per unit at a civilisation station. */
  fuelPrice(civId = null) {
    let price = 3;
    const civ = civId ? this.state.civs.get(civId) : null;
    if (civ?.template.economy?.strength?.includes('hydrogen')) price *= 0.7;
    return Math.round(price);
  }
}
