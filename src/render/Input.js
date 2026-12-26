/**
 * Input: keyboard + mouse with pointer lock, plus edge detection.
 * A single instance is shared by every game state.
 */
export class Input {
  constructor(element) {
    this.element = element;
    this.keys = new Set();
    this.pressed = new Set();
    this.released = new Set();
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheel = 0;
    this.buttons = new Set();
    this.clicked = new Set();
    this.pointerLocked = false;
    this.enabled = true;
    this.clientX = 0;
    this.clientY = 0;
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onMouseMove = this._onMouseMove.bind(this);
    this._onMouseDown = this._onMouseDown.bind(this);
    this._onMouseUp = this._onMouseUp.bind(this);
    this._onWheel = this._onWheel.bind(this);
    this._onLockChange = this._onLockChange.bind(this);
    this._onBlur = () => this.releaseAll();
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    window.addEventListener('mousemove', this._onMouseMove);
    element.addEventListener('mousedown', this._onMouseDown);
    window.addEventListener('mouseup', this._onMouseUp);
    element.addEventListener('wheel', this._onWheel, { passive: false });
    document.addEventListener('pointerlockchange', this._onLockChange);
  }

  dispose() {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    window.removeEventListener('mousemove', this._onMouseMove);
    this.element.removeEventListener('mousedown', this._onMouseDown);
    window.removeEventListener('mouseup', this._onMouseUp);
    this.element.removeEventListener('wheel', this._onWheel);
    document.removeEventListener('pointerlockchange', this._onLockChange);
  }

  _onKeyDown(e) {
    if (!this.enabled) return;
    // Never steal keys from UI inputs.
    const tag = (e.target?.tagName ?? '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return;
    if (!this.keys.has(e.code)) this.pressed.add(e.code);
    this.keys.add(e.code);
    // Space/Tab would scroll or move focus; F2 and F5 are browser-owned too.
    if (['Space', 'Tab', 'F2', 'F5', 'Slash'].includes(e.code)) e.preventDefault();
  }

  _onKeyUp(e) {
    this.keys.delete(e.code);
    this.released.add(e.code);
  }

  _onMouseMove(e) {
    this.clientX = e.clientX;
    this.clientY = e.clientY;
    if (this.pointerLocked) {
      this.mouseDX += e.movementX ?? 0;
      this.mouseDY += e.movementY ?? 0;
    }
  }

  _onMouseDown(e) {
    if (!this.enabled) return;
    this.buttons.add(e.button);
    this.clicked.add(e.button);
  }

  _onMouseUp(e) {
    this.buttons.delete(e.button);
  }

  _onWheel(e) {
    if (!this.enabled) return;
    this.wheel += e.deltaY;
    e.preventDefault();
  }

  _onLockChange() {
    this.pointerLocked = document.pointerLockElement === this.element;
    if (!this.pointerLocked) this.clearMouse();
  }

  clearMouse() {
    this.buttons.clear();
    this.clicked.clear();
    this.mouseDX = 0;
    this.mouseDY = 0;
  }

  releaseAll() {
    this.keys.clear();
    this.pressed.clear();
    this.released.clear();
    this.wheel = 0;
    this.clearMouse();
  }

  /** Request pointer lock; swallows browser cooldown rejections (Esc grace period). */
  requestPointerLock() {
    if (this.pointerLocked || document.pointerLockElement === this.element) return true;
    try {
      const p = this.element.requestPointerLock?.();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  exitPointerLock() {
    if (typeof document !== 'undefined' && document.pointerLockElement) {
      try { document.exitPointerLock?.(); } catch { /* browser already released */ }
    }
    this.pointerLocked = false;
    this.clearMouse();
  }

  isDown(code) {
    return this.keys.has(code);
  }

  anyDown(...codes) {
    return codes.some((c) => this.keys.has(c));
  }

  justPressed(code) {
    return this.pressed.has(code);
  }

  justClicked(button = 0) {
    return this.clicked.has(button);
  }

  /** Call at the end of every frame. */
  endFrame() {
    this.pressed.clear();
    this.released.clear();
    this.clicked.clear();
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheel = 0;
  }
}
