/**
 * Headless boot test: constructs the REAL Game (renderer stubbed, see
 * ./three-stub.mjs), boots it, and drives the menu/state-machine flows that a
 * player hits in the browser.
 *
 * This is the regression net for "Game builds its states before boot() creates
 * the GameState" and for the state machine re-entry semantics.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './helpers/dom.mjs';

async function bootGame() {
  const dom = await installDom('index.html');
  const { Game } = await import('../src/Game.js');
  const game = new Game();
  await game.boot();
  // Let boot()'s loading-screen timer fire while the DOM is still installed.
  await new Promise((resolve) => setTimeout(resolve, 400));
  return { dom, game };
}

/** Send a real keydown so the game's own Input class registers the press. */
function pressKey(dom, code) {
  dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { code, bubbles: true }));
}

function tick(game, frames = 5, dt = 1 / 60) {
  for (let i = 0; i < frames; i++) {
    game._tick(dt);
    game.input.endFrame();
  }
}

test('boot shows the menu and hides the loading screen', async (t) => {
  const { dom, game } = await bootGame();
  try {
    assert.equal(game.inMenu, true, 'main menu is up after boot');
    assert.ok(game.state, 'game state exists');
    assert.ok(game.data, 'data packs loaded');
    assert.equal(game.state.galaxy, null, 'the galaxy waits for a new game / load');
    assert.equal(game.states.currentName, null, 'no state entered yet');
    // The render loop must not throw while the menu is open.
    assert.doesNotThrow(() => tick(game, 10));
  } finally {
    dom.window.close();
    dom.restore();
  }
});

test('new game enters flight with a built scene and working controls', async (t) => {
  const { dom, game } = await bootGame();
  try {
    game.newGame('boot-test', 'Tester');
    const space = game.states.current;
    assert.equal(game.states.currentName, 'space');
    assert.equal(game.inMenu, false, 'menu hidden');
    assert.ok(space.scene, 'space scene exists');
    assert.equal(space.scene.state, game.state, 'scene is bound to the live game state');
    assert.ok(space.scene.system, 'scene built for the current system');
    assert.ok(space.scene.bodies.length > 3, 'system populated');
    assert.ok(space.controls, 'flight controls exist');
    assert.ok(space.scene.shipObject, 'player ship exists');
    assert.doesNotThrow(() => tick(game, 120));
  } finally {
    dom.window.close();
    dom.restore();
  }
});

test('pointer lock follows UI overlays: tutorial, pause quit to menu and resume flight', async (t) => {
  const { dom, game } = await bootGame();
  let lockCalls = 0;
  try {
    game.input.requestPointerLock = () => { lockCalls++; game.input.pointerLocked = true; return true; };
    game.input.exitPointerLock = () => { game.input.pointerLocked = false; };
    game.ui.settings.set('tutorial', true);
    game.newGame('pointer-boot', 'Tester');
    assert.equal(game.isTutorialOpen(), true, 'tutorial shown on fresh expedition');
    assert.equal(game.input.pointerLocked, false, 'tutorial card never holds a locked pointer');
    assert.equal(game.canLockPointer(), false);

    game.dismissTutorial();
    assert.equal(game.isTutorialOpen(), false);
    if (game.ui.modals.isOpen()) {
      assert.equal(game.canLockPointer(), false, 'no lock while an event modal is open');
      game.ui.modals.close();
    }
    assert.ok(lockCalls >= 1, 'closing tutorial and any spawn modal re-locks flight pointer');

    game._togglePause();
    assert.equal(game.paused, true);
    assert.equal(game.canLockPointer(), false);

    const locksBeforeQuit = lockCalls;
    game.input.pointerLocked = true; // simulate browser still holding lock
    document.getElementById('btn-quit').onclick();
    assert.equal(game.inMenu, true, 'main menu shown after abandon expedition');
    assert.equal(game.paused, false);
    assert.equal(game.input.pointerLocked, false, 'pointer is free on main menu');
    assert.equal(lockCalls, locksBeforeQuit, 'quitting to menu never re-requests pointer lock');

    // Main menu offers a resume button for the live in-memory session.
    const resumeBtn = document.getElementById('btn-resume-flight');
    assert.equal(resumeBtn.classList.contains('hidden'), false);
    resumeBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(game.inMenu, false);
    assert.ok(lockCalls > locksBeforeQuit, 'resume flight locks pointer again');
  } finally {
    dom.window.close();
    dom.restore();
  }
});

test('closing a modal on the galactic map does not lock pointer, and lock rejections are swallowed', async (t) => {
  const { dom, game } = await bootGame();
  let lockCalls = 0;
  const realExit = game.input.exitPointerLock.bind(game.input);
  try {
    game.ui.settings.set('tutorial', false);
    game.newGame('pointer-map', 'Tester');
    game.input.requestPointerLock = () => { lockCalls++; game.input.pointerLocked = true; return true; };
    game.input.exitPointerLock = () => { game.input.pointerLocked = false; };
    game.input.pointerLocked = true;

    game.states.change('map');
    assert.equal(game.canLockPointer(), false, 'map state never locks flight cursor');
    const beforeModal = lockCalls;
    game.ui.modals.open({ title: 'Test', paragraphs: ['body'], choices: [] });
    game.ui.modals.close();
    assert.equal(lockCalls, beforeModal, 'closing a modal on the map does not re-lock cursor');
    assert.equal(game.input.pointerLocked, false);

    // Back in flight with no overlays open, pointer lock is permitted again.
    game.states.change('space');
    assert.equal(game.canLockPointer(), true, 'space state permits pointer lock once overlays closed');
    game.tryLockPointer();
    assert.equal(game.input.pointerLocked, true);

    const input = game.input;
    input.pointerLocked = false;
    input.element.requestPointerLock = () => Promise.reject(new Error('SecurityError: cooldown'));
    assert.doesNotThrow(() => input.requestPointerLock(), 'rejected requestPointerLock promise is caught');
    input.buttons.add(0);
    input.pointerLocked = true;
    realExit();
    assert.equal(input.buttons.size, 0, 'unlock clears held mouse buttons');
    assert.equal(input.pointerLocked, false);
    await Promise.resolve();
  } finally {
    dom.window.close();
    dom.restore();
  }
});

test('loading a save rebuilds the scene instead of tearing it down', async (t) => {
  const { dom, game } = await bootGame();
  try {
    game.newGame('boot-load', 'Tester');
    const space = game.states.current;
    const systemName = space.scene.system.name;
    tick(game, 30);
    assert.equal(game.saveGame('slot1').ok, true);

    // Load while already flying: the state machine must re-enter (force) and
    // must not exit() the state it just re-entered.
    const res = game.loadGame('slot1');
    assert.equal(res.ok, true);
    assert.equal(game.states.currentName, 'space');
    assert.ok(space.scene.system, 'scene still built after load');
    assert.equal(space.scene.system.name, systemName);
    assert.ok(space.scene.bodies.length > 3, 'scene still populated after load');
    assert.ok(space.controls, 'controls still exist');
    assert.doesNotThrow(() => tick(game, 60));
  } finally {
    dom.window.close();
    dom.restore();
  }
});

test('a fresh Game (page reload) can continue an expedition', async (t) => {
  // One DOM = one localStorage, so the second Game sees the first one's saves.
  const { dom } = await bootGame();
  try {
    const first = dom.window.galaxyExplorerProbe ?? null;
    void first;
    const { Game } = await import('../src/Game.js');
    const gameOne = new Game();
    await gameOne.boot();
    gameOne.newGame('reload-test', 'Reloader');
    tick(gameOne, 30);
    assert.equal(gameOne.saveGame('autosave').ok, true);

    const gameTwo = new Game();
    await gameTwo.boot();
    const res = gameTwo.loadGame('autosave');
    assert.equal(res.ok, true, 'autosave loaded');
    assert.equal(gameTwo.states.currentName, 'space');
    assert.ok(gameTwo.states.current.scene.system, 'scene built for the loaded system');
    assert.equal(gameTwo.state.location.system.name, 'Kepler\'s Rest');
    assert.doesNotThrow(() => tick(gameTwo, 60));
  } finally {
    dom.window.close();
    dom.restore();
  }
});

test('loading a surface save enters the surface state (null payload tolerated)', async (t) => {
  const { dom, game } = await bootGame();
  try {
    game.newGame('boot-surface', 'Tester');
    const planet = game.state.location.system.planets.find((p) => p.landable)
      ?? game.state.location.system.planets[0];
    game.states.change('surface', { planet });
    assert.equal(game.states.currentName, 'surface');
    tick(game, 10);
    assert.equal(game.saveGame('slot2').ok, true);

    // Back to space, then load the surface save: enter() gets no payload.
    game.states.change('space');
    assert.equal(game.states.currentName, 'space');
    const res = game.loadGame('slot2');
    assert.equal(res.ok, true);
    assert.equal(game.states.currentName, 'surface', 'resumed on the surface');
    const surface = game.states.current;
    assert.ok(surface.scene, 'terrain scene exists');
    assert.ok(surface.character, 'character exists');
    assert.ok(surface.controls, 'character controls exist');
    assert.doesNotThrow(() => tick(game, 60));

    // And back up to the ship.
    surface.character.position.set(0, 0, 0);
    pressKey(dom, 'KeyF');
    tick(game, 2);
    assert.equal(game.states.currentName, 'space');
    assert.ok(game.states.current.controls, 'flight controls restored');
    assert.doesNotThrow(() => tick(game, 30));
  } finally {
    dom.window.close();
    dom.restore();
  }
});

test('a failing enter() is contained and does not spam every frame', async (t) => {
  const { dom, game } = await bootGame();
  try {
    game.newGame('boot-fail', 'Tester');
    const space = game.states.current;
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.join(' '));

    // Break the surface state, then try to enter it.
    game.states.register('broken', {
      name: 'broken',
      enter() { throw new Error('boom'); },
      update() { throw new Error('should never tick'); },
    });
    const ok = game.states.change('broken');
    console.error = originalError;

    assert.equal(ok, false, 'change reports failure');
    assert.equal(game.states.currentName, 'space', 'machine stayed on the previous state');
    assert.equal(game.states.current, space, 'same state instance');
    assert.equal(errors.length, 1, 'logged exactly once');
    assert.doesNotThrow(() => tick(game, 30), 'no per-frame crash');
  } finally {
    dom.window.close();
    dom.restore();
  }
});
