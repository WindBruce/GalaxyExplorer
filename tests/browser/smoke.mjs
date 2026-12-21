/**
 * Real-browser smoke test.
 *
 * Boots the game in headless Chromium with a real WebGL context and walks the
 * opening loop (menu -> new game -> galactic map -> surface), failing on any
 * console error, page error, failed request or shader program that did not
 * compile. The headless suites replace WebGLRenderer with a no-op, so this is
 * the only check that the GLSL compiles on a real driver.
 *
 *   node tests/browser/smoke.mjs
 *
 *   SMOKE_CHANNEL=chrome|msedge|chromium  pick the browser (default: try each)
 *   SMOKE_BASE_URL=http://127.0.0.1:8080  test a server that is already running
 *   SMOKE_SCREENSHOTS=1                   save screenshots under tests/browser/artifacts/
 *
 * Software GL renders the procedural sky at about one frame per second, so
 * every step waits for a state change instead of a fixed delay.
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ARTIFACTS = path.join(ROOT, 'tests', 'browser', 'artifacts');
const SCREENSHOTS = !!process.env.SMOKE_SCREENSHOTS;
const STEP_TIMEOUT = 60000;

// Software GL, so the test also runs on machines and CI runners without a GPU.
const GL_ARGS = [
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const problems = [];
const MAX_PROBLEMS = 20;
let suppressed = 0;

// A broken frame loop throws on every frame; keep the report readable.
function record(kind, text) {
  if (problems.length >= MAX_PROBLEMS) {
    suppressed += 1;
    return;
  }
  problems.push('[' + kind + '] ' + text);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startServer() {
  if (process.env.SMOKE_BASE_URL) {
    return { url: process.env.SMOKE_BASE_URL.replace(/\/$/, ''), stop() {} };
  }
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js'), String(port)], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  const url = 'http://127.0.0.1:' + port;
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const res = await fetch(url + '/api/health');
      if (res.ok) break;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      child.kill();
      throw new Error('static server did not start on ' + url);
    }
    await sleep(200);
  }
  return { url, stop: () => child.kill() };
}

async function launchBrowser() {
  const channels = process.env.SMOKE_CHANNEL
    ? [process.env.SMOKE_CHANNEL]
    : ['chrome', 'msedge', 'chromium'];
  const tried = [];
  for (const channel of channels) {
    try {
      return { browser: await chromium.launch({ channel, headless: true, args: GL_ARGS }), channel };
    } catch (err) {
      tried.push(channel + ': ' + String(err.message).split('\n')[0]);
    }
  }
  throw new Error('No usable Chromium found.\n  ' + tried.join('\n  ')
    + '\nInstall one with: npx playwright-core install chromium');
}

let server = null;
let browser = null;

// Never leave a server behind, whatever goes wrong.
const watchdog = setTimeout(() => {
  console.error('Smoke test timed out');
  if (server) server.stop();
  process.exit(2);
}, 600000);
watchdog.unref();

try {
  server = await startServer();
  const launched = await launchBrowser();
  browser = launched.browser;
  console.log('browser: ' + launched.channel + '   target: ' + server.url);

  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  // Pointer lock captures every mouse event, which makes the DOM buttons
  // unclickable for the automation. Mouse look is not part of this test, so
  // make the request a no-op instead of letting it lock the canvas.
  await context.addInitScript(() => {
    Element.prototype.requestPointerLock = () => Promise.resolve();
  });
  const page = await context.newPage();

  page.on('console', (msg) => {
    if (msg.type() === 'error') record('console', msg.text());
  });
  page.on('pageerror', (err) => record('pageerror', String((err && err.stack) || err)));
  page.on('requestfailed', (req) => record('request', req.method() + ' ' + req.url() + ' '
    + ((req.failure() && req.failure().errorText) || '')));
  page.on('response', (res) => {
    if (res.status() >= 400) record('http', res.status() + ' ' + res.url());
  });

  // Timer polling: with software GL a frame can take a second, and the
  // default requestAnimationFrame polling would be just as slow.
  const waitFor = (fn, arg, timeout = STEP_TIMEOUT) => page.waitForFunction(fn, arg, {
    timeout,
    polling: 100,
  });

  const status = () => page.evaluate(() => {
    const g = window.galaxyExplorer;
    return {
      current: g.states.currentName,
      modal: g.ui.modals.isOpen(),
      tutorial: !document.getElementById('tutorial').classList.contains('hidden'),
      paused: g.paused,
      frame: g.renderer.info.render.frame,
    };
  });

  // The opening may roll an event modal, show the tutorial card or leave the
  // game paused; clear whatever is up so the next key press reaches the game.
  async function settle() {
    let s = await status();
    if (s.modal) {
      await page.keyboard.press('Escape');
      await waitFor(() => !window.galaxyExplorer.ui.modals.isOpen());
      s = await status();
    }
    if (s.tutorial) {
      await page.locator('#tutorial [data-tutorial-ok]').click();
      await waitFor(() => document.getElementById('tutorial').classList.contains('hidden'));
      s = await status();
    }
    if (s.paused) {
      await page.locator('#btn-resume').click();
      await waitFor(() => !window.galaxyExplorer.paused);
    }
  }

  async function pressUntil(key, name) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      await settle();
      await page.keyboard.press(key);
      try {
        await waitFor((n) => window.galaxyExplorer.states.currentName === n, name, 10000);
        return;
      } catch {
        // Something rolled in front of the key press (an event modal): retry.
      }
    }
    throw new Error('pressing ' + key + ' never entered state "' + name + '"');
  }

  async function waitForFrames(count, timeout = STEP_TIMEOUT) {
    const from = (await status()).frame;
    await waitFor(
      (target) => window.galaxyExplorer.renderer.info.render.frame >= target,
      from + count,
      timeout,
    );
  }

  async function shot(name) {
    if (!SCREENSHOTS) return;
    mkdirSync(ARTIFACTS, { recursive: true });
    await page.screenshot({ path: path.join(ARTIFACTS, name + '.png') });
  }

  /** A star of the current map that is on screen and can be clicked. */
  async function findStarOnScreen() {
    return page.evaluate(() => {
      const g = window.galaxyExplorer;
      const scene = g.states.current.scene;
      const camera = scene.camera;
      camera.updateMatrixWorld();
      const canvas = g.renderer.domElement;
      const rect = canvas.getBoundingClientRect();
      const v = camera.position.clone();
      for (const s of scene.systemIndex) {
        v.set(s.position.x, s.position.y * 0.55, s.position.z).project(camera);
        if (v.z < -1 || v.z > 1 || Math.abs(v.x) < 0.2 || Math.abs(v.x) > 0.7) continue;
        if (Math.abs(v.y) < 0.2 || Math.abs(v.y) > 0.7) continue;
        const x = rect.left + (v.x * 0.5 + 0.5) * rect.width;
        const y = rect.top + (-v.y * 0.5 + 0.5) * rect.height;
        const el = document.elementFromPoint(x, y);
        if (!el || el.id !== 'game-canvas') continue;
        if (scene.pick(x, y, canvas)?.id !== s.id) continue;
        return { id: s.id, name: s.name, x, y };
      }
      return null;
    });
  }

  // Every shader program the renderer has built, with the compile log of any
  // that failed. An empty list means nothing has been drawn yet.
  function programs() {
    return page.evaluate(() => {
      const g = window.galaxyExplorer;
      const gl = g.renderer.getContext();
      const list = g.renderer.info.programs || [];
      const broken = list
        .filter((p) => p.diagnostics && !p.diagnostics.runnable)
        .map((p) => String(
          (p.diagnostics.fragmentShader && p.diagnostics.fragmentShader.log)
          || p.diagnostics.programLog
          || 'program is not runnable',
        ).trim());
      return {
        hasGL: !!gl,
        version: gl ? gl.getParameter(gl.VERSION) : null,
        total: list.length,
        broken,
        calls: g.renderer.info.render.calls,
      };
    });
  }

  // A shader can compile and still draw nothing, or draw with the wrong
  // lighting, so check the pixels too. Render the planet's surface mesh on its
  // own (anything else could sit behind or in front of the probe pixel: a
  // planet may orbit inside its star, and its ruin sits on the surface) and
  // read the centre pixel from the sun side, from the far side and with the
  // mesh hidden. The sun side must be lit and clearly brighter than the far
  // side, which only gets the ambient term.
  function planetProbe() {
    return page.evaluate(() => {
      const g = window.galaxyExplorer;
      const scene = g.states.current.scene;
      const body = scene.bodies.find((b) => b.kind === 'planet');
      if (!body) return { skipped: 'no planet in this system' };
      const surface = body.object.userData.surface;
      if (!surface) return { skipped: 'the planet has no surface mesh' };
      const camera = g.camera;
      const gl = g.renderer.getContext();
      const centre = body.object.getWorldPosition(camera.position.clone());
      const toStar = centre.clone().multiplyScalar(-1).normalize();
      const savedPosition = camera.position.clone();
      const savedQuaternion = camera.quaternion.clone();
      const hidden = [];
      const hide = (obj) => {
        if (obj.visible) {
          obj.visible = false;
          hidden.push(obj);
        }
      };
      for (const child of scene.root.children) if (child !== body.object) hide(child);
      for (const child of body.object.children) if (child !== surface) hide(child);
      const pixel = new Uint8Array(4);
      const readFrom = (direction) => {
        camera.position.copy(centre).addScaledVector(direction, body.radius * 2.5);
        camera.lookAt(centre);
        camera.updateMatrixWorld();
        g.renderer.render(g.scene, camera);
        gl.readPixels(
          Math.floor(gl.drawingBufferWidth / 2), Math.floor(gl.drawingBufferHeight / 2),
          1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel,
        );
        return Array.from(pixel);
      };
      const sunSide = readFrom(toStar);
      const farSide = readFrom(toStar.clone().multiplyScalar(-1));
      surface.visible = false;
      const without = readFrom(toStar);
      surface.visible = true;
      for (const obj of hidden) obj.visible = true;
      camera.position.copy(savedPosition);
      camera.quaternion.copy(savedQuaternion);
      camera.updateMatrixWorld();
      const sum = (c) => c[0] + c[1] + c[2];
      const delta = sunSide.reduce((total, v, i) => total + Math.abs(v - without[i]), 0);
      const lit = sum(sunSide) - sum(farSide);
      return { sunSide, farSide, without, delta, lit, draws: delta > 8, litFromStar: lit >= 30 };
    });
  }

  function check(step, report) {
    const ok = report.hasGL && report.total > 0 && report.broken.length === 0;
    if (!report.hasGL) problems.push('[' + step + '] no WebGL context');
    if (report.total === 0) problems.push('[' + step + '] no shader program was built: nothing was rendered');
    for (const log of report.broken) {
      problems.push('[' + step + '] shader program not runnable: ' + log.replace(/\s+/g, ' ').slice(0, 400));
    }
    console.log((ok ? 'ok   ' : 'FAIL ') + step + '   ('
      + report.version + ', ' + report.total + ' programs, ' + report.calls + ' draw calls)');
  }

  // ---- Boot ---------------------------------------------------------------
  await page.goto(server.url + '/', { waitUntil: 'load' });
  await page.waitForSelector('#main-menu:not(.hidden)', { timeout: STEP_TIMEOUT });
  console.log('ok   boot   (main menu shown)');

  // ---- New game: the space scene -------------------------------------------
  await page.locator('#btn-new-game').click();
  await waitFor(() => window.galaxyExplorer && window.galaxyExplorer.states.currentName === 'space');
  await settle();
  // The HUD only fills in once the loop is running and nothing blocks it.
  await waitFor(() => /^\d+\/\d+$/.test(document.getElementById('val-hull').textContent));
  await waitForFrames(2);
  check('space scene', await programs());
  const planet = await planetProbe();
  if (planet.skipped) {
    console.log('skip planet pixels   (' + planet.skipped + ')');
  } else if (planet.draws && planet.litFromStar) {
    console.log('ok   planet pixels   (centre rgba ' + planet.sunSide.join(',') + ' from the sun side, '
      + planet.farSide.join(',') + ' from the far side, ' + planet.without.join(',') + ' with the mesh hidden)');
  } else {
    problems.push('[space scene] planet surface probe failed: centre rgba '
      + planet.sunSide.join(',') + ' from the sun side, ' + planet.farSide.join(',')
      + ' from the far side, ' + planet.without.join(',') + ' with the mesh hidden');
  }
  await shot('01-space');

  // ---- Save in combat, reload, continue -----------------------------------
  // The renderer hangs a mesh on every hostile. A save taken in combat must
  // not carry it: after loading, the game would throw on every frame.
  await page.evaluate(() => window.galaxyExplorer.state.combat.spawn(1, 'pirate'));
  await waitForFrames(2); // let the renderer attach the mesh before saving
  await page.evaluate(() => window.galaxyExplorer.saveGame('autosave'));
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#main-menu:not(.hidden)', { timeout: STEP_TIMEOUT });
  await page.locator('#btn-continue').click();
  await waitFor(() => window.galaxyExplorer && window.galaxyExplorer.states.currentName === 'space');
  await settle();
  const hostiles = await page.evaluate(() => window.galaxyExplorer.state.combat.hostiles.length);
  if (hostiles !== 1) problems.push('[combat save] expected 1 hostile after continuing, got ' + hostiles);
  // A broken load throws inside the frame loop, so the frame counter stops.
  await waitForFrames(3, 15000);
  console.log('ok   combat save   (continued with ' + hostiles + ' hostile, loop still running)');

  // ---- Galactic map --------------------------------------------------------
  await pressUntil('KeyM', 'map');
  await page.waitForSelector('#map-ui:not(.hidden)', { timeout: STEP_TIMEOUT });
  await waitForFrames(2);
  check('galactic map', await programs());
  await shot('02-galactic-map');

  // Click a star: the map must select the system under the pointer.
  const star = await findStarOnScreen();
  if (!star) {
    problems.push('[galactic map] found no star to click');
  } else {
    await page.mouse.move(star.x, star.y);
    await page.mouse.click(star.x, star.y);
    await waitFor((id) => window.galaxyExplorer.states.current.selectedId === id, star.id, 10000);
    console.log('ok   map click   (selected ' + star.name + ')');
  }

  await pressUntil('KeyM', 'space');

  // The hostile from the saved combat is still alive: after leaving the
  // system and coming back it has to be on screen again.
  const hostile = await page.evaluate(() => {
    const g = window.galaxyExplorer;
    const h = g.state.combat.hostiles[0];
    if (!h) return 'no hostile';
    const scene = g.states.current.scene;
    return h._mesh && scene.root.children.includes(h._mesh) ? 'visible' : 'invisible';
  });
  if (hostile !== 'visible') {
    problems.push('[space scene] the hostile is ' + hostile + ' after re-entering the system');
  }
  console.log('ok   hostile back   (' + hostile + ')');

  // The map's handlers live on the window. Once the map is closed they must
  // not swallow the page's wheel events any more.
  const wheelBlocked = await page.evaluate(() => {
    const ev = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    document.body.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  if (wheelBlocked) problems.push('[galactic map] the closed map still swallows wheel events');
  console.log('ok   map closed   (wheel not swallowed: ' + !wheelBlocked + ')');

  // ---- Surface -------------------------------------------------------------
  // Probe, not a flight test: landing needs the ship piloted to a planet,
  // which is not scriptable here. Entering the state directly still builds
  // the real TerrainScene, which is what this checks.
  const landed = await page.evaluate(() => {
    const g = window.galaxyExplorer;
    const planets = g.state.location.system.planets || [];
    if (!planets.length) return false;
    const planet = planets.find((p) => p.landable) || planets[0];
    g.states.change('surface', { planet, ruin: null });
    return true;
  });
  if (!landed) {
    problems.push('[surface] the current system has no planet to land on');
  } else {
    await waitFor(() => window.galaxyExplorer.states.currentName === 'surface');
    await settle();
    await waitForFrames(2);
    check('surface scene', await programs());
    await shot('03-surface');
  }

  // ---- A new game starts from a clean slate --------------------------------
  // The reset path has to work in the live page too: the level, credits,
  // archive and hostiles of the previous run must not survive into it.
  const progress = () => ({
    level: window.galaxyExplorer.state.player.level,
    xp: window.galaxyExplorer.state.player.xp,
    credits: window.galaxyExplorer.state.player.credits,
    skills: window.galaxyExplorer.state.player.skills.length,
    archive: window.galaxyExplorer.state.archive.total,
    hostiles: window.galaxyExplorer.state.combat.hostiles.length,
  });
  await page.evaluate(() => {
    const g = window.galaxyExplorer;
    g.newGame('smoke-fresh', 'Smoke');
    if (g.ui.modals.isOpen()) g.ui.modals.close();
  });
  await settle();
  await waitForFrames(2);
  const fresh = await page.evaluate(progress);
  await page.evaluate(() => {
    const g = window.galaxyExplorer;
    g.state.addXp(400);
    g.state.player.credits += 5000;
    g.state.player.skills.push('exp_core1');
    g.state.archive.add('planet', 'smoke-dirty', { name: 'Dirty', summary: '' });
    g.state.combat.spawn(1, 'pirate');
    g.newGame('smoke-fresh', 'Smoke');
    if (g.ui.modals.isOpen()) g.ui.modals.close();
  });
  await settle();
  await waitForFrames(2);
  const restarted = await page.evaluate(progress);
  for (const key of Object.keys(fresh)) {
    if (restarted[key] !== fresh[key]) {
      problems.push('[new game] ' + key + ' carried over: ' + fresh[key] + ' -> ' + restarted[key]);
    }
  }
  console.log('ok   new game   (level ' + fresh.level + ', ' + fresh.credits + ' credits, '
    + fresh.archive + ' archive entries, ' + fresh.hostiles + ' hostiles)');

  // ---- The map shows the galaxy of the current game ------------------------
  // The point cloud is a snapshot of one galaxy: after a new game it has to
  // show the new one, not the galaxy the player just left.
  await page.evaluate(() => window.galaxyExplorer.states.change('map'));
  await waitFor(() => window.galaxyExplorer.states.currentName === 'map');
  await settle();
  await waitForFrames(2);
  const map = await page.evaluate(() => {
    const g = window.galaxyExplorer;
    const scene = g.states.current.scene;
    return {
      sameGalaxy: scene.galaxy === g.state.galaxy,
      hasHome: scene.systemIndex.some((s) => s.id === g.state.galaxy.home.id),
      points: scene.systemIndex.length,
      systems: g.state.galaxy.allSystems().length,
    };
  });
  if (!map.sameGalaxy) problems.push('[galactic map] the map still shows the previous galaxy');
  if (!map.hasHome) problems.push('[galactic map] the new home system is missing from the map');
  if (map.points !== map.systems) {
    problems.push('[galactic map] the map holds ' + map.points + ' points for ' + map.systems + ' systems');
  }
  const rebuiltStar = await findStarOnScreen();
  if (!rebuiltStar) {
    problems.push('[galactic map] found no star to click on the rebuilt map');
  } else {
    await page.mouse.move(rebuiltStar.x, rebuiltStar.y);
    await page.mouse.click(rebuiltStar.x, rebuiltStar.y);
    await waitFor((id) => window.galaxyExplorer.states.current.selectedId === id, rebuiltStar.id, 10000);
  }
  console.log('ok   map rebuild   (' + map.points + ' points, home present: ' + map.hasHome
    + ', click selected ' + (rebuiltStar ? rebuiltStar.name : 'nothing') + ')');
  await page.evaluate(() => window.galaxyExplorer.states.change('space'));
  await waitFor(() => window.galaxyExplorer.states.currentName === 'space');
} catch (err) {
  problems.push('[smoke] ' + String((err && err.stack) || err));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) server.stop();
}

if (problems.length) {
  console.error('\nSmoke test FAILED with ' + (problems.length + suppressed) + ' problem(s):');
  for (const line of problems) console.error('  ' + line);
  if (suppressed) console.error('  ... and ' + suppressed + ' more');
  process.exit(1);
}
console.log('\nSmoke test passed.');
