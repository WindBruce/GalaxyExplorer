/**
 * MapState: the 3D galactic map.
 *
 * Shows the whole Milky Way, the player's jump range, plotted routes, region
 * information and the selected system's dossier. Jumping is executed here.
 */
import { GalaxyMapScene } from '../render/GalaxyMapScene.js';

export class MapState {
  constructor(game) {
    this.game = game;
    this.name = 'map';
    this.scene = null;
    this.selectedId = null;
    this.clickGuard = 0;
  }

  enter() {
    const game = this.game;
    // The point cloud is a snapshot of one galaxy. A new game or a loaded
    // save replaces the galaxy, so the scene has to be built again instead
    // of showing the galaxy the player just left.
    if (this.scene && this.scene.galaxy !== game.state.galaxy) {
      game.scene.remove(this.scene.root);
      this.scene.dispose();
      this.scene = null;
    }
    if (!this.scene) {
      this.scene = new GalaxyMapScene(game.state);
      this.scene.build();
    } else {
      this.scene.syncBookmarks?.();
      this.scene.updateRangeMesh();
      this.scene.updateRoute();
    }
    game.scene.add(this.scene.root);
    // The map's mouse and wheel handlers only belong to an open map.
    this.scene.bind();
    this.selectedId = game.state.location.systemId;
    this.scene.setSelected(this.selectedId);
    game.input.exitPointerLock();
    game.ui.showGalacticMap(this.scene, this);
    game.ui.hud.hide();
    game.bus.emit('map:opened', {});
  }

  exit() {
    const state = this.game.state;
    if (state?.ftl?.cancelJump()) {
      this.game.ui.notify(
        this.game.i18n.t('ftl.jumpCancelled'),
        this.game.i18n.t('ftl.jumpCancelledBody', { n: state.ftl.lastJump?.fuelCost ?? 0 }),
        'warn'
      );
    }
    if (this.scene) {
      this.scene.unbind();
      this.game.scene.remove(this.scene.root);
    }
    this.game.ui.hideGalacticMap();
    this.game.ui.hud.show();
  }

  /** Begin charging a jump to the selected system; arrival happens after chargeTime. */
  jump() {
    const game = this.game;
    const state = game.state;
    const targetId = this.selectedId;
    const started = state.ftl.beginJump(targetId);
    if (!started.ok) {
      game.ui.notify(
        game.i18n.t('state.jumpUnavailable'),
        game.i18n.reason(started),
        'warn'
      );
      return false;
    }
    game.ui.map?.updateJumpCharge?.(0, this._targetName(targetId));
    return true;
  }

  _targetName(id) {
    return this.game.state?.galaxy?.getSystem?.(id)?.name ?? id ?? '';
  }

  _completeJump(check, targetId) {
    const game = this.game;
    const state = game.state;
    state.stats.jumpsMade += 1;
    state.stats.distanceTravelledLy += check.distanceLy;
    state.addXp(100 + Math.round(check.distanceLy * 0.4));
    game.ui.hideGalacticMap();
    game.states.change('space');
    game.ui.notify(
      game.i18n.t('state.ftlComplete'),
      game.i18n.t('state.ftlCompleteBody', {
        d: check.distanceLy.toFixed(0), f: check.fuelCost,
      }),
      'ftl'
    );
  }

  update(dt) {
    const game = this.game;
    this.scene.update(dt);

    if (game.state.ftl.jumping) {
      const res = game.state.ftl.updateCharge(dt);
      game.ui.map?.updateJumpCharge?.(res.progress, this._targetName(game.state.ftl.lastJump?.toId));
      if (res.done) {
        this._completeJump(res.check, res.systemId);
        return;
      }
    }

    // Click to select (ignore drags).
    this.clickGuard -= dt;
    if (game.input.justClicked(0) && this.clickGuard <= 0) {
      // Input tracks the pointer in clientX/clientY. Reading any other field
      // picks whatever happens to sit at the centre of the canvas.
      const pick = this.scene.pick(
        game.input.clientX,
        game.input.clientY,
        game.renderer.domElement
      );
      if (pick) {
        this.select(pick.id);
      }
    }
    if (game.input.justPressed('Escape') || game.input.justPressed('KeyM')) {
      game.ui.hideGalacticMap();
      game.states.change('space');
    }
    if (game.input.justPressed('KeyF')) {
      this.scene.focus(this.selectedId);
    }
    if (game.input.justPressed('KeyR')) {
      this.scene.resetView();
    }
  }

  select(id) {
    this.selectedId = id;
    this.scene.setSelected(id);
    this.game.ui.updateGalacticMapSelection(id);
  }
}
