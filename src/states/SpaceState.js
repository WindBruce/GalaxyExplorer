/**
 * SpaceState: flight inside a star system.
 *
 * Owns the SpaceScene, flight controls, targeting, scanning, mining, combat,
 * landing/docking and the transition to the galactic map.
 */
import * as THREE from '../../vendor/three.module.js';
import { SpaceScene } from '../render/SpaceScene.js';
import { FlightControls } from '../render/FlightControls.js';
import { makeBeam, makeBolt, makeExplosion, makeGlowTexture, makeHostileShip, makeWreck } from '../render/Objects.js';
import { EventSystem } from '../sim/EventSystem.js';
import { DEFAULT_BINDINGS } from '../ui/Settings.js';

const LAND_DISTANCE_FACTOR = 2.6;
const DOCK_DISTANCE = 150;
const SALVAGE_RANGE = 160;
const SCAN_RANGE_FACTOR = 6.0;

export class SpaceState {
  constructor(game) {
    this.game = game;
    this.i18n = game.i18n;
    this.name = 'space';
    // Built on enter(): Game constructs the states before boot() creates the
    // GameState, and loading a save replaces that state object entirely.
    this.scene = null;
    this.controls = null;
    this.target = null;
    this.scanProgress = 0;
    this.scanning = null;
    this.mining = false;
    this.miningBeam = null;
    this.fireCooldown = 0;
    this.bolts = [];
    this.explosions = [];
    this.landPrompt = null;
    this.dockPrompt = null;
    this.wreckMeshes = new Map();
    this.salvageTarget = null;
    this.enemyBolts = new Map();
    this._hostileMeshes = new Map();
    this.eventTimer = 30;
    this.time = 0;
  }

  /**
   * The scene is created lazily and rebuilt whenever the game state object
   * changes (new game or load), so it always matches the live simulation.
   */
  _ensureScene() {
    const game = this.game;
    if (this.scene && this.scene.state === game.state) return this.scene;
    if (this.scene) {
      game.scene.remove(this.scene.root);
      this.scene.dispose();
    }
    this.scene = new SpaceScene(game.state);
    return this.scene;
  }

  enter() {
    const game = this.game;
    const state = game.state;
    if (!state) return;
    const system = state.location.system ?? state.galaxy.home;
    state.location.systemId = system.id;
    state.location.system = system;
    state.location.mode = 'space';

    const scene = this._ensureScene();
    scene.build(system);
    // The scene was just rebuilt, so any mesh the hostiles still hold belongs
    // to the old scene and has to go. A forced re-entry (a loaded save) skips
    // exit(), so this cannot be left to exit() alone.
    for (const h of state.combat.hostiles) h._mesh = null;
    this.wreckMeshes.clear();
    this.salvageTarget = null;
    this.enemyBolts.clear();
    this._hostileMeshes.clear();
    game.scene.add(scene.root);

    this.controls = new FlightControls(game.camera, scene.shipObject);
    this.controls.reset();

    game.ui.hud.setSystem(system);
    game.ui.hud.show();
    game.ui.notify(
      this.i18n.t('state.arrived', { name: system.name }),
      this.i18n.t('gen.systemSummary', {
        star: this.i18n.content('starclass', system.star.classId, system.star.classLabel, 'label'),
        planets: this.i18n.tp('gen.planets', system.planets.length, { n: system.planets.length }),
        extras: system.summary,
      }),
      'system'
    );

    // Intro event roll when arriving somewhere new.
    this._rollEvent(true);
    game.bus.emit('space:entered', { systemId: system.id });
  }

  exit() {
    if (this.scene) {
      this.game.scene.remove(this.scene.root);
      this.scene.dispose();
    }
    // The renderer objects belong to the scene that was just disposed. Drop
    // them: a hostile that keeps its old mesh would go on shooting while
    // being invisible when the player comes back to the system.
    for (const h of this.game.state?.combat?.hostiles ?? []) h._mesh = null;
    this.bolts = [];
    this.explosions = [];
    if (this.miningBeam) {
      this.scene?.root.remove(this.miningBeam);
      this.miningBeam = null;
    }
    this.mining = false;
    this.target = null;
    this.scanning = null;
    this.wreckMeshes.clear();
    this.salvageTarget = null;
    this.enemyBolts.clear();
    this._hostileMeshes.clear();
    this.game.ui.hud.setPrompt(null);
  }

  /** Try to trigger a narrative event for the current context. */
  _rollEvent(force = false) {
    const state = this.game.state;
    const ctx = EventSystem.contextFrom(state.location.system);
    const ev = state.events.maybeRoll(ctx, force ? 12 : 45);
    if (ev) this.game.ui.showEvent(ev);
  }

  update(dt) {
    const game = this.game;
    const state = game.state;
    const input = game.input;
    this.time += dt;
    // Never run half-initialised (a failed enter() must not spam the console).
    if (!state || !this.scene || !this.controls) return;

    if (state.ship.destroyed) {
      game.ui.hud.setPrompt(this.i18n.t('state.destroyed'));
      if (input.justPressed('KeyR')) this._respawn();
      return;
    }

    // --- Flight ----------------------------------------------------------
    const flight = this.controls.update(dt, input, state.shipSystem.stats.thrust / 70);
    state.location.position = {
      x: this.scene.shipObject.position.x,
      y: this.scene.shipObject.position.y,
      z: this.scene.shipObject.position.z,
    };

    // Engine plume intensity.
    for (const plume of this.scene.shipObject.userData.plumes) {
      plume.material.uniforms.uIntensity.value = this.controls.thrustLevel;
    }
    game.audio?.setThrust(this.controls.thrustLevel);

    this.scene.update(dt, game.camera);

    // --- Targeting -------------------------------------------------------
    if (input.justPressed('Tab')) this._cycleTarget();
    const shipPos = this.scene.shipObject.position;
    const near = this.scene.nearestBody(shipPos, 4200);
    if (!this.target || (this.target && this.target.object && !this.target.object.parent)) {
      this.target = near;
    }
    if (near && (!this.target || near.distance < (this.target.distance ?? Infinity) - 60)) this.target = near;
    // Hostiles within combat range also become a target for the dossier.
    let closestHostile = null;
    let closestHostileD = 1600;
    for (const h of state.combat.hostiles) {
      if (!h._mesh) continue;
      const d = h._mesh.position.distanceTo(shipPos);
      if (d < closestHostileD) { closestHostileD = d; closestHostile = h; }
    }
    if (closestHostile) {
      const tDist = this.target ? this.target.object.getWorldPosition(new THREE.Vector3()).distanceTo(shipPos) : Infinity;
      if (!this.target || this.target.kind === 'hostile' || closestHostileD < tDist * 0.6) {
        this.target = this._hostileTargetInfo(closestHostile);
      }
    }

    // --- Scanning --------------------------------------------------------
    const bind = (action) => (typeof game.binding === 'function' ? game.binding(action) : DEFAULT_BINDINGS[action]);
    if (input.justPressed(bind('scan')) && this.target && this.target.kind !== 'hostile') this._startScan(this.target);
    if (this.scanning) {
      this.scanProgress += dt / Math.max(0.05, state.shipSystem.scanDuration());
      if (this.scanProgress >= 1) this._completeScan();
    }

    // --- Weapons ---------------------------------------------------------
    this.fireCooldown = Math.max(0, this.fireCooldown - dt);
    this._rangeWarnTimer = Math.max(0, (this._rangeWarnTimer ?? 0) - dt);
    if (this._burstLeft > 0) {
      this._burstTimer -= dt;
      while (this._burstLeft > 0 && this._burstTimer <= 0) {
        this._burstLeft -= 1;
        this._burstTimer += 0.09;
        this._spawnBolt();
      }
    }
    if (input.buttons.has(0) && this.fireCooldown <= 0 && state.combat.hostiles.length) {
      const range = state.shipSystem.stats.weaponRange;
      let nearestD = Infinity;
      for (const h of state.combat.hostiles) {
        const d = Math.hypot(h.position.x - shipPos.x, h.position.y - shipPos.y, h.position.z - shipPos.z);
        if (d < nearestD) nearestD = d;
      }
      if (range > 0 && nearestD > range) {
        this.fireCooldown = 0.25;
        if (this._rangeWarnTimer <= 0) {
          this._rangeWarnTimer = 4;
          game.ui.notify(
            this.i18n.t('combat.outOfRange'),
            this.i18n.t('combat.outOfRangeBody', { n: Math.round(nearestD), r: Math.round(range) }),
            'warn'
          );
        }
      } else {
        this._fireWeapon();
      }
    }

    // --- Mining ----------------------------------------------------------
    const asteroid = this.scene.nearestAsteroid(shipPos, 90);
    if (input.buttons.has(2) && asteroid) {
      this._mine(asteroid, dt);
    } else if (this.miningBeam) {
      this.scene.root.remove(this.miningBeam);
      this.miningBeam = null;
      this.mining = false;
    }

    // --- Landing / docking prompts ---------------------------------------
    this._updateWrecks(dt, shipPos);
    this._updatePrompts(shipPos);

    if (input.justPressed(bind('land'))) {
      if (this.landPrompt) this._land(this.landPrompt);
      else if (this.dockPrompt) this._dock(this.dockPrompt);
    }

    // --- Combat entities -------------------------------------------------
    const ambush = state.combat.updateEncounters(dt, { nearStation: this._isNearStation(shipPos) });
    if (ambush?.length) {
      game.ui.notify(
        this.i18n.t('combat.ambush'),
        this.i18n.tp('hud.hostiles', ambush.length, { n: ambush.length }),
        'danger'
      );
    }
    state.combat.update(dt);
    this._updateHostiles(dt);

    // --- Camera / mode keys ----------------------------------------------
    if (input.justPressed(bind('view'))) {
      const mode = this.controls.toggleCamera();
      game.ui.notify(mode === 'first' ? this.i18n.t('state.cockpit') : this.i18n.t('state.external'), null, 'info');
    }
    if (input.justPressed(bind('map'))) {
      game.states.change('map');
      return;
    }
    if (input.justPressed(bind('rescue')) && state.ship.fuel < 2) {
      const res = state.ftl.rescueTow();
      if (res.ok) {
        this.scene.build(state.location.system);
        this.wreckMeshes.clear();
        this.enemyBolts.clear();
        this._hostileMeshes.clear();
        this.controls = new FlightControls(this.game.camera, this.scene.shipObject);
        this.controls.reset();
      } else {
        game.ui.notify(this.i18n.t('notify.rescueFail'), this.i18n.reason(res), 'warn');
      }
    }
    if (input.justPressed('KeyE')) {
      const scoop = state.combat.salvageNearest(SALVAGE_RANGE);
      if (scoop.ok) {
        game.audio?.sfx('ui');
        game.ui.notify(
          this.i18n.t('notify.salvage'),
          this.i18n.t('notify.salvageBody', { n: scoop.qty, name: this.i18n.content('resource', scoop.resource, scoop.resource) }),
          'good'
        );
      }
    }

    // --- Dynamic events ---------------------------------------------------
    this.eventTimer -= dt;
    if (this.eventTimer <= 0) {
      this.eventTimer = 40 + Math.random() * 30;
      if (!state.events.current) this._rollEvent();
    }

    // --- Survival: fuel/hull warnings ------------------------------------
    this._updateWarnings(dt);

    // --- HUD -------------------------------------------------------------
    game.ui.hud.update(this._hudData(flight, near));
  }

  // ---------------------------------------------------------------------
  // Targeting & scanning
  // ---------------------------------------------------------------------

  _hostileTargetInfo(h) {
    const kindName = this.i18n.t(`combat.kind.${h.kind}`);
    return {
      object: h._mesh,
      kind: 'hostile',
      data: h,
      name: kindName,
      label: this.i18n.t('combat.hostileHint'),
      radius: h._mesh?.userData?.radius ?? 10,
      distance: h._mesh ? h._mesh.position.distanceTo(this.scene.shipObject.position) : 0,
      hostile: true,
    };
  }

  _isNearStation(shipPos) {
    const radius = this.game.state.combat.stationSafeRadius ?? 520;
    for (const b of this.scene.bodies) {
      if (b.kind !== 'station') continue;
      if (b.object.getWorldPosition(new THREE.Vector3()).distanceTo(shipPos) < radius) return true;
    }
    return false;
  }

  _cycleTarget() {
    const state = this.game.state;
    const bodies = this.scene.bodies.filter((b) => b.kind !== 'asteroid');
    const hostiles = state.combat.hostiles.filter((h) => h._mesh).map((h) => this._hostileTargetInfo(h));
    const candidates = [...hostiles, ...bodies];
    if (!candidates.length) return;
    const idx = this.target ? candidates.findIndex((b) => b.data === this.target.data) : -1;
    this.target = candidates[(idx + 1) % candidates.length];
    this.game.ui.notify(this.i18n.t('state.target', { name: this.target.name }), this.target.label, 'info');
  }

  _startScan(body) {
    if (this.scanning || body.kind === 'hostile') return;
    const state = this.game.state;
    const dist = body.object.getWorldPosition(new THREE.Vector3()).distanceTo(this.scene.shipObject.position);
    const range = state.shipSystem.stats.scanRange * 900 + body.radius * 3;
    if (dist > range) {
      this.game.ui.notify(
      this.i18n.t('state.outOfRange'),
      this.i18n.t('state.outOfRangeBody', { n: Math.round(dist) }),
      'warn'
    );
      return;
    }
    this.scanning = body;
    this.scanProgress = 0;
    this.scene.spawnScanPulse(body.object.getWorldPosition(new THREE.Vector3()), '#66ffee', body.radius * 4);
    this.game.ui.hud.setScan({ active: true, name: body.name, progress: 0 });
  }

  _completeScan() {
    const body = this.scanning;
    this.scanning = null;
    this.scanProgress = 0;
    const state = this.game.state;
    state.markScanned(body.data, body.kind);
    this.game.ui.hud.setScan({ active: false, name: body.name, progress: 1 });
    const info = this._describe(body);
    this.game.ui.notify(this.i18n.t('state.scanComplete', { name: body.name }), info, 'scan');
    this.game.ui.showScanResult(body, info);
  }

  _describe(body) {
    const d = body.data;
    const T = (k, v) => this.i18n.t(k, v);
    const list = (ids) => ids.map((id) => this.i18n.content('resource', id, id)).join(', ');
    switch (body.kind) {
      case 'planet':
        return T('gen.scanPlanet', {
          desc: d.description,
          list: d.resources.map((r) => `${list([r.id])} x${r.quantity}`).join(', '),
        });
      case 'star':
        return T('gen.scanStar', {
          label: this.i18n.content('starclass', d.classId, d.classLabel, 'label'),
          spectral: d.spectral, temp: d.temp,
          mass: d.mass.toFixed(2), age: d.ageGyr.toFixed(1),
        });
      case 'station':
        return T('gen.scanStation', {
          kind: T(`label.stationkind.${d.kind}`, {}),
          derelict: d.derelict ? ` (${T('modal.derelict')})` : '',
          owner: d.owner ? this.i18n.content('civilization', d.owner, d.owner, 'name') : T('cargo.unknown'),
        });
      case 'ruin':
        return T('gen.scanRuin', { desc: d.description, age: d.ageGyr.toFixed(1) });
      case 'anomaly':
        return T('gen.scanAnomaly', {
          kind: this.i18n.content('anomalyKind', d.kind, d.kind),
          p: (d.hazard * 100).toFixed(0), list: list(d.resources),
        });
      case 'asteroid':
        return T('gen.scanAsteroid', { list: list(d.resources.map((r) => r.id)) });
      default:
        return '';
    }
  }

  // ---------------------------------------------------------------------
  // Mining / weapons / combat
  // ---------------------------------------------------------------------

  _mine(asteroid, dt = 1 / 60) {
    if (!this.miningBeam) {
      this.miningBeam = makeBeam('#ffaa33', 120);
      this.scene.root.add(this.miningBeam);
      this.mining = true;
    }
    const from = this.scene.shipObject.position;
    const to = asteroid.world;
    this.miningBeam.position.copy(from);
    this.miningBeam.lookAt(to);
    const dist = from.distanceTo(to);
    this.miningBeam.scale.set(1, Math.max(0.1, dist / 120), 1);
    this.miningBeam.visible = true;

    this._mineCooldown = (this._mineCooldown ?? 0) - dt;
    if (this._mineCooldown <= 0) {
      const state = this.game.state;
      const stats = state.shipSystem.stats;
      this._mineCooldown = state.shipSystem.miningInterval();
      const resources = asteroid.object.userData.resources ?? this.target?.data?.resources ?? [{ id: 'iron', quantity: 100 }];
      const got = state.resources.mine(resources, stats.miningYield);
      const names = Object.entries(got).map(([id, q]) => `${id} +${q}`).join(', ');
      if (names) this.game.ui.notify(this.i18n.t('state.extracted'), names, 'mine');
    }
  }

  _fireWeapon() {
    const state = this.game.state;
    const stats = state.shipSystem.stats;
    if (stats.damage <= 0) return;
    const shots = state.shipSystem.burstShotsPerTrigger();
    this.fireCooldown = (1 / Math.max(0.2, stats.fireRate || 1)) * (shots > 1 ? 1.5 : 1);
    this._spawnBolt();
    this._burstLeft = shots - 1;
    if (this._burstLeft > 0) this._burstTimer = 0.09;
  }

  _spawnBolt() {
    const stats = this.game.state.shipSystem.stats;
    const bolt = makeBolt('#ff88aa');
    const ship = this.scene.shipObject;
    bolt.position.copy(ship.position).addScaledVector(new THREE.Vector3(0, 0, -1).applyQuaternion(ship.quaternion), 4);
    bolt.lookAt(ship.position.clone().addScaledVector(new THREE.Vector3(0, 0, -1).applyQuaternion(ship.quaternion), 1000));
    bolt.userData.velocity = new THREE.Vector3(0, 0, -1).applyQuaternion(ship.quaternion).multiplyScalar(900);
    bolt.userData.damage = stats.damage;
    bolt.userData.maxDist = Math.max(50, stats.weaponRange || 900);
    bolt.userData.travelled = 0;
    this.scene.root.add(bolt);
    this.bolts.push(bolt);
    this.game.state.bus.emit('weapon:fired', {});
  }

  _updateHostiles(dt) {
    const state = this.game.state;
    const shipPos = this.scene.shipObject.position;
    const activeIds = new Set(state.combat.hostiles.map((h) => h.id));

    // Drop meshes for hostiles that died or disengaged since last frame.
    for (const [id, mesh] of this._hostileMeshes) {
      if (activeIds.has(id)) continue;
      if (mesh.position.distanceTo(shipPos) < state.combat.disengageRange) {
        const ex = makeExplosion();
        ex.position.copy(mesh.position);
        this.scene.root.add(ex);
        this.explosions.push(ex);
      }
      this.scene.root.remove(mesh);
      this._hostileMeshes.delete(id);
    }

    for (const h of state.combat.hostiles) {
      let mesh = this._hostileMeshes.get(h.id);
      if (!mesh) {
        mesh = makeHostileShip(h.kind, h.color);
        this.scene.root.add(mesh);
        this._hostileMeshes.set(h.id, mesh);
      }
      h._mesh = mesh;
      mesh.position.set(h.position.x, h.position.y, h.position.z);
      mesh.lookAt(shipPos);
      if (mesh.userData.spinPart) {
        mesh.userData.spinPart.rotation.z += dt * 1.6;
        mesh.userData.spinPart.rotation.y += dt * 0.7;
      }

      // Player bolts hitting hostiles (remove after loop via dead flag below).
      for (let i = this.bolts.length - 1; i >= 0; i--) {
        const bolt = this.bolts[i];
        if (bolt.userData.dead) continue;
        if (bolt.position.distanceTo(mesh.position) < (mesh.userData.radius ?? 10)) {
          state.combat.playerFire(h.id);
          bolt.userData.dead = true;
          this.scene.root.remove(bolt);
        }
      }
    }
    this.bolts = this.bolts.filter((b) => !b.userData.dead);

    // Expire player bolts once they have flown beyond weapon range.
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      const bolt = this.bolts[i];
      bolt.position.addScaledVector(bolt.userData.velocity, dt);
      bolt.userData.life -= dt;
      bolt.userData.travelled = (bolt.userData.travelled ?? 0) + bolt.userData.velocity.length() * dt;
      if (bolt.userData.life <= 0 || bolt.userData.travelled > (bolt.userData.maxDist ?? 900)) {
        this.scene.root.remove(bolt);
        this.bolts.splice(i, 1);
      }
    }

    // Sync visible enemy tracer bolts with CombatSystem.projectiles.
    const liveShots = new Set(state.combat.projectiles.map((p) => p.id));
    for (const [id, mesh] of this.enemyBolts) {
      if (!liveShots.has(id)) {
        this.scene.root.remove(mesh);
        this.enemyBolts.delete(id);
      }
    }
    for (const p of state.combat.projectiles) {
      let mesh = this.enemyBolts.get(p.id);
      if (!mesh) {
        mesh = makeBolt(p.color || '#ff8844');
        mesh.scale.setScalar(1.5);
        this.scene.root.add(mesh);
        this.enemyBolts.set(p.id, mesh);
      }
      mesh.position.set(p.position.x, p.position.y, p.position.z);
      mesh.lookAt(p.position.x + p.velocity.x, p.position.y + p.velocity.y, p.position.z + p.velocity.z);
    }

    // Explosions.
    for (let i = this.explosions.length - 1; i >= 0; i--) {
      const ex = this.explosions[i];
      ex.userData.life -= dt;
      const t = 1 - ex.userData.life / ex.userData.maxLife;
      ex.scale.setScalar(0.4 + t * 3.2);
      ex.children[0].material.opacity = 1 - t;
      ex.children[1].material.opacity = (1 - t) * 0.9;
      if (ex.userData.life <= 0) {
        this.scene.root.remove(ex);
        this.explosions.splice(i, 1);
      }
    }
  }

  // ---------------------------------------------------------------------
  // Landing, docking, prompts
  // ---------------------------------------------------------------------

  /** Sync visible wreck debris + beacons with CombatSystem.wrecks. */
  _updateWrecks(dt, shipPos) {
    const wrecks = this.game.state.combat.wrecks;
    const live = new Set(wrecks.map((w) => w.id));
    for (const [id, mesh] of this.wreckMeshes) {
      if (!live.has(id)) {
        this.scene.root.remove(mesh);
        this.wreckMeshes.delete(id);
      }
    }
    let best = null;
    let bestD = SALVAGE_RANGE;
    for (const w of wrecks) {
      let mesh = this.wreckMeshes.get(w.id);
      if (!mesh) {
        let seed = 0;
        for (let i = 0; i < w.id.length; i++) seed = (seed * 31 + w.id.charCodeAt(i)) >>> 0;
        mesh = makeWreck(seed);
        this.scene.root.add(mesh);
        this.wreckMeshes.set(w.id, mesh);
      }
      mesh.position.set(w.position.x, w.position.y, w.position.z);
      mesh.userData.ring.rotation.y += dt * 0.9;
      mesh.userData.ring.rotation.x = 0.6 + Math.sin(this.time * 1.4) * 0.2;
      mesh.userData.glow.material.opacity = 0.7 + Math.sin(this.time * 4) * 0.25;
      const d = Math.hypot(w.position.x - shipPos.x, w.position.y - shipPos.y, w.position.z - shipPos.z);
      if (d < bestD) {
        bestD = d;
        best = { wreck: w, distance: d };
      }
    }
    this.salvageTarget = best;
  }

  _updatePrompts(shipPos) {
    this.landPrompt = null;
    this.dockPrompt = null;
    let prompt = null;

    for (const b of this.scene.bodies) {
      if (b.kind === 'planet') {
        const world = b.object.getWorldPosition(new THREE.Vector3());
        const d = world.distanceTo(shipPos);
        if (b.data.landable && d < b.radius * LAND_DISTANCE_FACTOR * this.game.state.shipSystem.landingRangeFactor()) {
          this.landPrompt = { planet: b.data, body: b, distance: d };
          prompt = this.i18n.t('state.land', {
            name: b.data.name,
            type: this.i18n.content('planettype', b.data.type, b.data.typeLabel, 'label'),
          });
        }
      } else if (b.kind === 'station') {
        const world = b.object.getWorldPosition(new THREE.Vector3());
        const d = world.distanceTo(shipPos);
        if (d < DOCK_DISTANCE) {
          this.dockPrompt = { station: b.data, distance: d };
          prompt = this.i18n.t('state.dock', { name: b.data.name });
        }
      } else if (b.kind === 'anomaly') {
        const world = b.object.getWorldPosition(new THREE.Vector3());
        const d = world.distanceTo(shipPos);
        if (d < b.radius * 1.2) prompt = this.i18n.t('state.scanAnomaly', { name: b.data.name });
      }
    }
    if (this.salvageTarget) {
      const w = this.salvageTarget.wreck;
      prompt = this.i18n.t('prompt.salvageWreck', {
        resource: this.i18n.content('resource', w.resource, w.resource),
        qty: w.qty,
        dist: Math.round(this.salvageTarget.distance),
      });
    }
    this.game.ui.hud.setPrompt(prompt);
  }

  _land(prompt) {
    const state = this.game.state;
    state.location.planetId = prompt.planet.id;
    state.location.landingSite = null;
    state.stats.planetsLanded += 1;
    state.bus.emit('landing', { planetId: prompt.planet.id, systemId: state.location.systemId });
    state.addXp(80);
    this.game.states.change('surface', { planet: prompt.planet, ruin: null });
  }

  _dock(prompt) {
    this.game.ui.showStation(prompt.station);
  }

  _respawn() {
    const state = this.game.state;
    const home = state.galaxy.home;
    state.ship.destroyed = false;
    state.ship.hull = state.ship.maxHull;
    state.ship.shield = state.ship.maxShield;
    state.ship.fuel = state.ship.maxFuel;
    state.location.systemId = home.id;
    state.location.system = home;
    state.combat.clear();
    this.scene.build(home);
    this.controls = new FlightControls(this.game.camera, this.scene.shipObject);
    this.controls.reset();
    this.game.ui.notify(this.i18n.t('state.respawn'), this.i18n.t('state.respawnBody'), 'warn');
    state.player.credits = Math.max(0, state.player.credits - 4000);
  }

  _updateWarnings(dt) {
    const state = this.game.state;
    this._warnTimer = (this._warnTimer ?? 0) - dt;
    if (this._warnTimer > 0) return;
    this._warnTimer = 12;
    if (state.ship.fuel < 2) {
      this.game.ui.notify(this.i18n.t('state.dryFuel'), this.i18n.t('state.dryFuelBody'), 'danger');
    } else if (state.ship.fuel < state.ship.maxFuel * 0.15) {
      this.game.ui.notify(this.i18n.t('state.lowFuel'), this.i18n.t('state.lowFuelBody'), 'warn');
    }
    if (state.ship.hull < state.ship.maxHull * 0.3) {
      this.game.ui.notify(this.i18n.t('state.hullCritical'), this.i18n.t('state.hullCriticalBody'), 'warn');
    }
  }

  _hudData(flight, near) {
    const state = this.game.state;
    const ship = state.ship;
    const stats = state.shipSystem.stats;
    return {
      system: state.location.system,
      speed: flight.speed,
      maxSpeed: flight.maxSpeed,
      boost: flight.boost,
      hull: ship.hull, maxHull: ship.maxHull,
      shield: ship.shield, maxShield: ship.maxShield,
      fuel: ship.fuel, maxFuel: ship.maxFuel,
      cargoUsed: state.resources.used, cargoMax: state.resources.capacity,
      power: stats.powerOutput, powerDraw: stats.powerDraw,
      target: this.target ? {
        name: this.target.kind === 'hostile' ? this.i18n.t(`combat.kind.${this.target.data.kind}`) : this.target.name,
        label: this.target.kind === 'hostile' ? '' : this.target.label,
        distance: this.target.object.getWorldPosition(new THREE.Vector3()).distanceTo(this.scene.shipObject.position),
        scanned: this.target.data?.scanned,
        hostile: this.target.kind === 'hostile',
        hp: this.target.data?.hp, maxHp: this.target.data?.maxHp,
        shield: this.target.data?.shield, maxShield: this.target.data?.maxShield,
      } : null,
      scanning: this.scanning ? { name: this.scanning.name, progress: this.scanProgress } : null,
      combat: state.combat.hostiles.length,
      stardate: state.clock.stardate,
      region: state.galaxy.regions.find((r) => r.id === state.location.system?.regionId)?.name ?? '',
    };
  }
}
