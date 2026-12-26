/**
 * Game: the orchestrator. Owns the renderer, camera, input, UI, state machine
 * and the main loop, and wires every subsystem to the global event bus.
 */
import * as THREE from '../vendor/three.module.js';
import { loadAllData, loadI18nPacks } from './core/DataLoader.js';
import { bus } from './core/EventBus.js';
import { i18n } from './core/I18n.js';
import { GameState } from './sim/GameState.js';
import { saveSystem } from './core/SaveSystem.js';
import { StateMachine } from './states/StateMachine.js';
import { SpaceState } from './states/SpaceState.js';
import { SurfaceState } from './states/SurfaceState.js';
import { MapState } from './states/MapState.js';
import { Input } from './render/Input.js';
import { Notifications } from './ui/Notifications.js';
import { HUD } from './ui/HUD.js';
import { Panels } from './ui/Panels.js';
import { Modals } from './ui/Modals.js';
import { GalacticMapUI } from './ui/GalacticMapUI.js';
import { MainMenu } from './ui/MainMenu.js';
import { Settings, DEFAULT_BINDINGS } from './ui/Settings.js';
import { GameAudio } from './core/Audio.js';

const PANEL_ACTIONS = ['cargo', 'ship', 'skills', 'tech', 'archaeology', 'civs', 'archive', 'missions', 'systemMap'];

const SETTINGS_KEY = 'F2';

export class Game {
  constructor() {
    this.bus = bus;
    this.i18n = i18n;
    this.data = null;
    this.state = null;
    this.save = saveSystem;
    this.canvas = document.getElementById('game-canvas');
    this.paused = false;
    this.autosaveTimer = 0;
    this.hudModuleTimer = 0;

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.audio = null;
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(68, window.innerWidth / window.innerHeight, 0.35, 90000);
    this.camera.position.set(0, 40, 240);

    this.input = new Input(this.canvas);
    this.notifications = new Notifications(document.getElementById('notifications'));
    this.ui = {
      notify: (title, body, kind, ttl, speak = false) =>
        this.notifications.notify(title, body, kind, ttl, speak),
      hud: null, panels: null, modals: null, map: null, menu: null,
    };
    this.ui.hud = new HUD(this);
    this.ui.panels = new Panels(this);
    this.ui.modals = new Modals(this);
    this.ui.map = new GalacticMapUI(this);
    this.ui.menu = new MainMenu(this);
    this.ui.settings = new Settings(this);
    this._bindPauseButtons();
    this.audio = new GameAudio(this.ui.settings);
    this.applyQuality();
    // Voice narration of transmissions, analyses and mission updates.
    this.notifications.onSpeak = (line) => this.ui.settings.speak(line);
    // Modal + map conveniences so states can talk to the UI through one object.
    Object.assign(this.ui, {
      showEvent: (ev) => this.ui.modals.showEvent(ev),
      showStation: (station) => this.ui.modals.showStation(station),
      showScanResult: (body, info) => this.ui.modals.showScanResult(body, info),
      showAnalysis: (res) => this.ui.modals.showAnalysis(res),
      openDialogue: (civId) => this.ui.modals.openDialogue(civId),
      openTrade: (civId, station) => this.ui.modals.openTrade(civId, station),
      openPanel: (name) => this.ui.panels.open(name),
      closePanel: () => this.ui.panels.close(),
      showGalacticMap: (scene, mapState) => this.ui.map.show(scene, mapState),
      hideGalacticMap: () => this.ui.map.hide(),
      updateGalacticMapSelection: (id) => this.ui.map.updateSelection(id),
    });

    this.states = new StateMachine(this);
    this.states.register('space', new SpaceState(this));
    this.states.register('surface', new SurfaceState(this));
    this.states.register('map', new MapState(this));

    window.addEventListener('resize', () => this._onResize());
    this.canvas.addEventListener('click', () => {
      this.tryLockPointer();
    });

    this._wireBus();
    this.clock = { last: performance.now() };
  }

  _wireBus() {
    const T = (k, v) => this.i18n.t(k, v);
    bus.on('player:levelup', ({ level }) => {
      this.ui.notify(T('notify.levelup'), T('notify.levelupBody', { n: level }), 'good');
    });
    bus.on('archive:added', (record) => {
      this.ui.notify(T('notify.archive'), T('notify.archiveBody', { name: record.name }), 'scan', 4200);
    });
    bus.on('civ:discovered', ({ name }) => {
      this.ui.notify(T('notify.firstContact'), T('notify.firstContactBody', { name }), 'good');
    });
    bus.on('quest:started', ({ title }) => {
      this.ui.notify(T('notify.missionAccepted'), title, 'info');
    });
    bus.on('quest:completed', ({ title, rewards }) => {
      const bits = [];
      if (rewards?.credits) bits.push(T('missions.rewardCredits', { n: rewards.credits.toLocaleString() }));
      if (rewards?.research) bits.push(T('missions.rewardResearch', { n: rewards.research }));
      if (rewards?.xp) bits.push(T('missions.rewardXp', { n: rewards.xp }));
      const line = `${title}${bits.length ? ` — ${bits.join(', ')}` : ''}`;
      this.ui.notify(T('notify.missionComplete'), line, 'good', 6500, true);
    });
    bus.on('quest:available', ({ title }) => {
      this.ui.notify(T('notify.newContract'), title, 'info', 6500, true);
    });
    bus.on('tech:researched', ({ name }) => {
      this.ui.notify(T('notify.techResearched'), name, 'good');
    });
    bus.on('tech:reconstructed', ({ name }) => {
      this.ui.notify(T('notify.techReconstructed'), T('notify.techReconstructedBody', { name }), 'good');
    });
    bus.on('skill:unlocked', ({ name }) => {
      this.ui.notify(T('notify.skillLearned'), name, 'good');
    });
    bus.on('civ:politics', ({ title, text }) => {
      this.ui.notify(title, text, 'info', 8000, true);
    });
    bus.on('ship:destroyed', (payload) => {
      const lost = payload?.lost ?? {};
      const n = Object.values(lost).reduce((s, v) => s + v, 0);
      this.ui.notify(
        T('notify.shipDestroyed'),
        n ? T('notify.shipDestroyedCargo', { n }) : T('notify.shipDestroyedBody'),
        'danger',
        20000
      );
      this.audio?.sfx('hit');
    });
    bus.on('combat:started', () => this.audio?.sfx('notify'));
    bus.on('combat:playerHit', () => this.audio?.sfx('hit'));
    bus.on('combat:hit', () => this.audio?.sfx('fire'));
    bus.on('hostile:destroyed', () => this.audio?.sfx('hit'));
    bus.on('wreck:salvaged', ({ resource, qty }) => {
      this.ui.notify(T('notify.salvage'), T('notify.salvageBody', { name: resource, n: qty }), 'good');
    });
    bus.on('ftl:rescue', ({ cost }) => {
      this.ui.notify(T('notify.rescue'), T('notify.rescueBody', { n: cost.toLocaleString() }), 'warn', 8000, true);
    });
    bus.on('ftl:start', () => this.audio?.sfx('jump'));
    bus.on('i18n:changed', () => this._onLocaleChanged());
  }

  applyQuality() {
    const cap = this.ui.settings?.pixelCap?.() ?? 2;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, cap));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  }

  binding(action) {
    return this.ui.settings?.binding(action) ?? DEFAULT_BINDINGS[action];
  }

  /** Re-render every open surface when the language changes. */
  _onLocaleChanged() {
    if (!this.ui) return;
    this.i18n.applyToDocument();
    const open = this.ui.panels?.current ?? null;
    if (open) this.ui.panels.open(open);
    if (this.ui.modals?.isOpen()) {
      const modal = this.ui.modals.current;
      if (modal?.rerender) modal.rerender();
      else if (modal?.title) this.ui.modals.open(modal);
    }
    if (this.ui.settings?.isOpen()) this.ui.settings.open();
    this.ui.hud?.setSystem(this.state?.location?.system ?? null);
    if (this.state?.location?.mode === 'surface') {
      this.ui.hud?.setPlanet(this.state.location.planet ?? null, null);
    }
    if (this.ui.menu?.isOpen()) this.ui.menu.show();
  }

  async boot() {
    const status = document.getElementById('loading-status');
    const fill = document.getElementById('loading-fill');
    const step = (pct, text) => {
      fill.style.width = `${pct}%`;
      status.textContent = text;
    };
    // Language first: every later status string is localised.
    const packs = await loadI18nPacks();
    this.i18n.load(packs);
    this.i18n.applyToDocument();
    step(10, this.i18n.t('app.loading'));
    this.data = await loadAllData();
    step(45, 'Generating procedural galaxy…');
    this.state = new GameState(this.data);
    step(70, 'Initialising systems…');
    this.ui.menu.show();
    step(100, 'Ready');
    // Capture the element: this timer can outlive the global document lookup.
    const loading = document.getElementById('loading');
    setTimeout(() => loading?.classList.add('hidden'), 350);
    this.start();
  }

  newGame(seed, playerName = 'Commander') {
    if (!this.state) this.state = new GameState(this.data);
    this.state.newGame(seed, playerName);
    this.ui.menu.hide();
    this.ui.hud.setSystem(this.state.location.system);
    this.ui.notify(
      this.i18n.t('state.arrived', { name: this.state.location.system.name }),
      this.i18n.t('gen.systemSummary', {
        star: this.state.location.system.star.classLabel,
        planets: this.i18n.tp('gen.planets', this.state.location.system.planets.length, {
          n: this.state.location.system.planets.length,
        }),
        extras: this.state.location.system.summary,
      }),
      'good',
      12000
    );
    this.states.change('space', null, true);
    this.paused = false;
    this.audio?.resume();
    this.audio?.setAmbience('space');
    if (!this._showTutorial()) this.tryLockPointer();
    this.saveGame('autosave');
  }

  _showTutorial() {
    if (!this.ui.settings.get('tutorial')) return false;
    this.input.exitPointerLock();
    const el = document.getElementById('tutorial');
    if (!el) return false;
    el.classList.remove('hidden');
    el.innerHTML = `<div class="tutorial-card"><h3>${this.i18n.t('tutorial.title')}</h3><p>${this.i18n.t('tutorial.body')}</p><button class="btn primary" data-tutorial-ok="1">${this.i18n.t('tutorial.ok')}</button></div>`;
    el.querySelector('[data-tutorial-ok]')?.addEventListener('click', () => {
      this.dismissTutorial();
    });
    return true;
  }

  dismissTutorial() {
    const el = document.getElementById('tutorial');
    if (el) el.classList.add('hidden');
    this.ui.settings?.set('tutorial', false);
    this.tryLockPointer();
  }

  /** True when the first-flight tutorial card is covering the screen. */
  isTutorialOpen() {
    const el = document.getElementById('tutorial');
    return !!el && !el.classList.contains('hidden');
  }

  /** Pointer is only locked during unobstructed flight on surface or in space. */
  canLockPointer() {
    if (!this.state || this.inMenu || this.paused) return false;
    const current = this.states?.currentName;
    if (current !== 'space' && current !== 'surface') return false;
    if (this.isTutorialOpen()) return false;
    const pm = document.getElementById('pause-menu');
    if (pm && !pm.classList.contains('hidden')) return false;
    if (this.ui?.panels?.isOpen?.() || this.ui?.modals?.isOpen?.() || this.ui?.settings?.isOpen?.()) return false;
    return true;
  }

  tryLockPointer() {
    if (!this.canLockPointer()) return false;
    return this.input?.requestPointerLock?.() ?? false;
  }

  /** Resume the in-memory session from the title menu without reloading. */
  resumeFromMenu() {
    if (!this.state) return false;
    this.ui.menu.hide();
    this.ui.hud?.show();
    this.paused = false;
    document.getElementById('pause-menu')?.classList.add('hidden');
    this.tryLockPointer();
    return true;
  }

  loadGame(slot) {
    const res = this.save.load(slot, this.state);
    if (res.ok) {
      this.ui.menu.hide();
      this.ui.hud.setSystem(this.state.location.system);
      // Force the re-entry: the world under the current state just changed.
      this.states.change(this.state.location.mode === 'surface' ? 'surface' : 'space', null, true);
      this.tryLockPointer();
    }
    return res;
  }

  saveGame(slot = 'slot1') {
    const res = this.save.save(slot, this.state);
    this.ui.notify(
      res.ok ? this.i18n.t('notify.saved') : this.i18n.t('notify.saveFailed'),
      res.ok
        ? this.i18n.t('notify.savedBody', { slot, kb: (res.bytes / 1024).toFixed(0) })
        : this.i18n.reason(res),
      res.ok ? 'good' : 'danger'
    );
    return res;
  }

  _onResize() {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.applyQuality();
  }

  get inMenu() {
    return !this.ui.menu.root.classList.contains('hidden');
  }

  /** Read a line aloud when voice narration is enabled (see Settings). */
  narrate(text) {
    this.ui?.settings?.speak(text);
  }

  _handleGlobalKeys() {
    const input = this.input;
    if (this.isTutorialOpen()) {
      if (input.justPressed('Escape')) {
        if (this.ui.modals.isOpen()) this.ui.modals.close();
        else this.dismissTutorial();
      } else if (input.justPressed('Enter') || input.justPressed('Space')) {
        if (!this.ui.modals.isOpen()) this.dismissTutorial();
      }
      return;
    }
    if (input.justPressed(SETTINGS_KEY)) {
      if (this.ui.settings.isOpen()) this.ui.settings.close();
      else this.ui.settings.open();
      return;
    }
    if (this.ui.settings.isOpen()) {
      if (input.justPressed('Escape')) this.ui.settings.close();
      return;
    }
    for (const panel of PANEL_ACTIONS) {
      if (input.justPressed(this.binding(panel))) {
        if (this.ui.modals.isOpen()) return;
        this.ui.panels.open(panel);
        return;
      }
    }
    if (input.justPressed('Escape')) {
      if (this.ui.modals.isOpen()) {
        this.ui.modals.close();
        return;
      }
      if (this.ui.panels.isOpen()) {
        this.ui.panels.close();
        return;
      }
      if (this.states.currentName === 'map') {
        this.states.change('space');
        return;
      }
      this._togglePause();
    }
  }

  _togglePause() {
    this._setPaused(!this.paused);
  }

  _setPaused(value, { lock = true } = {}) {
    this.paused = value;
    const menu = document.getElementById('pause-menu');
    menu.classList.toggle('hidden', !value);
    const layer = document.getElementById('pause-layer');
    if (layer) layer.textContent = this.i18n.t('pause.layer');
    if (value) {
      const ioStatus = document.getElementById('pause-io-status');
      if (ioStatus) ioStatus.textContent = '';
      this.input.exitPointerLock();
    } else if (lock) {
      this.tryLockPointer();
    }
  }

  _bindPauseButtons() {
    document.getElementById('btn-resume').onclick = () => this._setPaused(false);
    document.getElementById('btn-save').onclick = () => {
      this.saveGame('slot1');
      this._setPaused(false);
    };
    document.getElementById('btn-pause-load').onclick = () => {
      this._setPaused(false, { lock: false });
      this.ui.menu.show();
      this.ui.menu.showSaves();
    };
    document.getElementById('btn-pause-help').onclick = () => {
      this._setPaused(false, { lock: false });
      this.ui.menu.show();
      this.ui.menu.showHelp();
    };
    document.getElementById('btn-quit').onclick = () => {
      this.saveGame('autosave');
      this._setPaused(false, { lock: false });
      this.ui.menu.show();
    };
    document.getElementById('btn-settings').onclick = () => {
      this.ui.settings.open();
    };
    document.getElementById('btn-pause-export').onclick = () => {
      const res = this.exportSaveFile();
      const st = document.getElementById('pause-io-status');
      if (st) st.textContent = res.ok ? this.i18n.t('save.exportOk') : `${this.i18n.t('save.exportFailed')}: ${res.reason ?? ''}`;
    };
    document.getElementById('btn-pause-import').onclick = () => {
      const input = document.getElementById('pause-import-file');
      if (input) { input.value = ''; input.click(); }
    };
    document.getElementById('pause-import-file').onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const res = await this.importSaveFile(file);
      const st = document.getElementById('pause-io-status');
      if (st) {
        st.textContent = res.ok
          ? this.i18n.t('save.importOk')
          : `${this.i18n.t('save.importFailed')}: ${res.reason ?? this.state.lastLoadError ?? ''}`;
      }
    };
  }

  /** Export the running game state as a JSON download. */
  exportSaveFile() {
    const id = this.state?.location?.systemId ?? 'save';
    const res = this.save.exportFile(this.state, `galaxy-explorer-${id}.json`);
    this.ui.notify(
      res.ok ? this.i18n.t('save.exportOk') : this.i18n.t('save.exportFailed'),
      res.ok ? this.i18n.t('save.exportOkBody', { kb: (res.bytes / 1024).toFixed(1) }) : String(res.reason ?? ''),
      res.ok ? 'good' : 'danger'
    );
    return res;
  }

  /** Import a JSON save string into the running state and rebuild the scene. */
  importSaveText(text) {
    const res = this.save.importJSON(this.state, text);
    if (res.ok) {
      this._setPaused(false, { lock: false });
      this.ui.menu.hide();
      this.ui.hud.setSystem(this.state.location.system);
      this.states.change(this.state.location.mode === 'surface' ? 'surface' : 'space', null, true);
      this.tryLockPointer();
      this.ui.notify(this.i18n.t('save.importOk'), '', 'good');
    } else {
      this.ui.notify(this.i18n.t('save.importFailed'), res.reason ?? this.state.lastLoadError ?? '', 'danger');
    }
    return res;
  }

  /** Read a File chosen in an <input type=file> and import it as JSON. */
  async importSaveFile(file) {
    if (!file) return { ok: false, reason: 'No file selected' };
    try {
      const text = typeof file.text === 'function'
        ? await file.text()
        : await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result));
          r.onerror = () => reject(r.error);
          r.readAsText(file);
        });
      return this.importSaveText(text);
    } catch (err) {
      const reason = String(err?.message ?? err);
      if (this.state) this.state.lastLoadError = reason;
      this.ui.notify(this.i18n.t('save.importFailed'), reason, 'danger');
      return { ok: false, reason };
    }
  }

  start() {
    const loop = (now) => {
      requestAnimationFrame(loop);
      const dt = Math.min(0.05, (now - this.clock.last) / 1000);
      this.clock.last = now;
      this._tick(dt);
    };
    requestAnimationFrame(loop);
  }

  _tick(dt) {
    const input = this.input;
    if (this.paused || !this.state || this.inMenu) {
      if (input.pointerLocked) input.exitPointerLock();
      this.audio?.setAmbience('menu');
      this.audio?.setThrust(0);
      input.endFrame();
      return;
    }
    this.audio?.sync();
    const mode = this.states.currentName === 'surface'
      ? 'surface'
      : (this.state.combat?.inCombat ? 'combat' : 'space');
    this.audio?.setAmbience(mode);

    this._handleGlobalKeys();

    const uiBlocking = this.ui.modals.isOpen() || this.ui.panels.isOpen() || this.ui.settings.isOpen();
    if (uiBlocking && input.pointerLocked) input.exitPointerLock();
    if (!uiBlocking) {
      this.state.clock.update(dt);
      this.state.player.playtime += dt;
      this.state.civs.update(dt);
      this.states.update(dt);
      this.state.shipSystem.recharge(dt);
    }

    // HUD module summary (throttled).
    this.hudModuleTimer -= dt;
    if (this.hudModuleTimer <= 0) {
      this.hudModuleTimer = 0.5;
      const mods = this.state.shipSystem.loadoutSummary()
        .map(({ module }) => module?.name?.split(' (')[0])
        .filter(Boolean);
      const el = document.getElementById('hud-modules');
      if (el) el.textContent = mods.join(' · ');
    }

    this.autosaveTimer += dt;
    if (this.autosaveTimer > 120) {
      this.autosaveTimer = 0;
      this.saveGame('autosave');
    }

    const cam = this.states.currentName === 'map' ? this.states.current?.scene?.camera : this.camera;
    if (cam) this.renderer.render(this.scene, cam);

    input.endFrame();
  }
}
