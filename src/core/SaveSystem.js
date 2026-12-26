/**
 * Save/load system.
 *
 * Saves live in localStorage (browser) with three manual slots plus an
 * autosave slot, and can be exported/imported as JSON files. All persistence
 * goes through GameState.serialize(), so the format is versioned by
 * construction.
 */
const PREFIX = 'galaxyexplorer.save.';
export const SLOTS = ['autosave', 'slot1', 'slot2', 'slot3'];

function storage() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* access can throw in sandboxed contexts */
  }
  return null;
}

export class SaveSystem {
  constructor() {
    this.lastError = null;
  }

  save(slot, state) {
    const store = storage();
    if (!store) {
      this.lastError = 'localStorage unavailable';
      return { ok: false, reason: this.lastError };
    }
    try {
      const payload = JSON.stringify(state.serialize());
      store.setItem(PREFIX + slot, payload);
      this.lastError = null;
      return { ok: true, slot, bytes: payload.length };
    } catch (err) {
      this.lastError = String(err);
      return { ok: false, reason: this.lastError };
    }
  }

  load(slot, state) {
    const store = storage();
    if (!store) return { ok: false, reason: 'localStorage unavailable' };
    const raw = store.getItem(PREFIX + slot);
    if (!raw) return { ok: false, reason: 'Empty slot' };
    try {
      const parsed = JSON.parse(raw);
      const ok = state.deserialize(parsed);
      return ok
        ? { ok: true, slot, save: parsed }
        : { ok: false, reason: state.lastLoadError ?? 'Corrupt save' };
    } catch (err) {
      return { ok: false, reason: String(err) };
    }
  }

  peek(slot) {
    const store = storage();
    if (!store) return null;
    const raw = store.getItem(PREFIX + slot);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return {
        slot,
        savedAt: parsed.savedAt,
        stardate: parsed.clock?.stardate,
        player: parsed.player?.name,
        level: parsed.player?.level,
        credits: parsed.player?.credits,
        system: parsed.location?.systemId,
        archiveEntries: parsed.archive?.length ?? 0,
        questsCompleted: parsed.quests?.completed?.length ?? 0,
        version: parsed.version,
      };
    } catch {
      return null;
    }
  }

  allSlots() {
    return SLOTS.map((s) => this.peek(s));
  }

  remove(slot) {
    storage()?.removeItem(PREFIX + slot);
  }

  /** Serialised save as pretty JSON text. */
  exportJSON(state) {
    return JSON.stringify(state.serialize(), null, 2);
  }

  _download(payload, filename) {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
      return { ok: false, reason: 'Download unavailable in this environment' };
    }
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body?.appendChild(a);
    // jsdom logs an unimplemented navigation error when an <a download> is clicked.
    if (/jsdom/i.test(typeof navigator !== 'undefined' ? navigator.userAgent ?? '' : '')) {
      a.addEventListener('click', (e) => e.preventDefault(), { once: true });
    }
    try {
      a.click();
    } catch (err) {
      a.remove();
      URL.revokeObjectURL?.(url);
      return { ok: false, reason: String(err) };
    }
    a.remove();
    setTimeout(() => URL.revokeObjectURL?.(url), 5000);
    return { ok: true, bytes: payload.length };
  }

  /** Export the live game state as a downloadable JSON file (browser only). */
  exportFile(state, filename = 'galaxy-explorer-save.json') {
    return this._download(this.exportJSON(state), filename);
  }

  /** Export a stored localStorage slot verbatim (without touching live state). */
  exportSlotFile(slot) {
    const raw = storage()?.getItem(PREFIX + slot);
    if (!raw) return { ok: false, reason: 'Empty slot' };
    let pretty = raw;
    try { pretty = JSON.stringify(JSON.parse(raw), null, 2); } catch { /* keep raw */ }
    return this._download(pretty, `galaxy-explorer-${slot}.json`);
  }

  /** Import a save from a JSON string; failures always record lastLoadError. */
  importJSON(state, text) {
    try {
      const parsed = JSON.parse(text);
      if (state.deserialize(parsed)) return { ok: true };
      return { ok: false, reason: state.lastLoadError ?? 'Corrupt save' };
    } catch (err) {
      const reason = String(err?.message ?? err);
      state.lastLoadError = reason;
      return { ok: false, reason };
    }
  }
}

export const saveSystem = new SaveSystem();
