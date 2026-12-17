'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FRAME_KEYS = ['idle', 'eat', 'grin', 'xd', 'wait'];
const BUILTIN_SKINS = ['purple', 'heterochromia'];
const SOUND_SETS = ['boing', 'nya', 'duck', 'custom'];

const DEFAULT_PREFS = {
  skin: 'purple',
  size: 136,
  opacity: 1,
  bubbleScale: 1,
  bubbleFontScale: 1,
  bubbleAutoHideSec: 8,
  turnCostBubble: true,
  completionEasterEgg: true,
  completionSound: false,
  reviewAlertEnabled: true,
  reviewAlertSound: true,
  soundEnabled: true,
  soundSet: 'boing',
  volume: 0.78,
  customAudioPath: '',
  patCount: 0,
  selectedConvId: '',
  overlayEnabled: true,
  overlayX: null,
  overlayY: null,
  customDialogues: [],
  customFrames: {
    idle: '',
    eat: '',
    grin: '',
    xd: '',
    wait: ''
  }
};

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeCustomDialogues(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const txt = String(item ?? '').trim().slice(0, 120);
    if (!txt || seen.has(txt)) continue;
    seen.add(txt);
    out.push(txt);
    if (out.length >= 60) break;
  }
  return out;
}

function normalizeCustomFrames(raw) {
  const out = { idle: '', eat: '', grin: '', xd: '', wait: '' };
  if (!raw || typeof raw !== 'object') return out;
  for (const k of FRAME_KEYS) {
    out[k] = typeof raw[k] === 'string' ? raw[k].trim() : '';
  }
  return out;
}

function normalizePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const skin = BUILTIN_SKINS.includes(src.skin) ? src.skin : DEFAULT_PREFS.skin;
  const soundSet = SOUND_SETS.includes(src.soundSet) ? src.soundSet : DEFAULT_PREFS.soundSet;
  const autoHide = Number(src.bubbleAutoHideSec);
  const bubbleAutoHideSec = [0, 5, 8, 15, 30].includes(autoHide) ? autoHide : DEFAULT_PREFS.bubbleAutoHideSec;
  return {
    skin,
    size: Math.round(clampNum(src.size, 72, 220, DEFAULT_PREFS.size)),
    opacity: Math.round(clampNum(src.opacity, 0.35, 1, DEFAULT_PREFS.opacity) * 100) / 100,
    bubbleScale: Math.round(clampNum(src.bubbleScale, 0.65, 1.5, DEFAULT_PREFS.bubbleScale) * 100) / 100,
    bubbleFontScale: Math.round(clampNum(src.bubbleFontScale, 0.75, 1.5, DEFAULT_PREFS.bubbleFontScale) * 100) / 100,
    bubbleAutoHideSec,
    turnCostBubble: src.turnCostBubble !== undefined ? Boolean(src.turnCostBubble) : DEFAULT_PREFS.turnCostBubble,
    completionEasterEgg: src.completionEasterEgg !== undefined ? Boolean(src.completionEasterEgg) : DEFAULT_PREFS.completionEasterEgg,
    completionSound: src.completionSound !== undefined ? Boolean(src.completionSound) : DEFAULT_PREFS.completionSound,
    reviewAlertEnabled: src.reviewAlertEnabled !== undefined ? Boolean(src.reviewAlertEnabled) : DEFAULT_PREFS.reviewAlertEnabled,
    reviewAlertSound: src.reviewAlertSound !== undefined ? Boolean(src.reviewAlertSound) : DEFAULT_PREFS.reviewAlertSound,
    soundEnabled: src.soundEnabled !== undefined ? Boolean(src.soundEnabled) : DEFAULT_PREFS.soundEnabled,
    soundSet,
    volume: Math.round(clampNum(src.volume, 0, 1, DEFAULT_PREFS.volume) * 100) / 100,
    customAudioPath: typeof src.customAudioPath === 'string' ? src.customAudioPath.trim() : '',
    patCount: Math.max(0, Math.floor(Number(src.patCount) || 0)),
    selectedConvId: typeof src.selectedConvId === 'string' ? src.selectedConvId.trim().toLowerCase() : '',
    overlayEnabled: src.overlayEnabled !== undefined ? Boolean(src.overlayEnabled) : DEFAULT_PREFS.overlayEnabled,
    overlayX: src.overlayX !== null && src.overlayX !== undefined && Number.isFinite(Number(src.overlayX))
      ? Math.round(Number(src.overlayX))
      : null,
    overlayY: src.overlayY !== null && src.overlayY !== undefined && Number.isFinite(Number(src.overlayY))
      ? Math.round(Number(src.overlayY))
      : null,
    customDialogues: normalizeCustomDialogues(src.customDialogues),
    customFrames: normalizeCustomFrames(src.customFrames)
  };
}

class PrefsStore {
  constructor(storageDir) {
    this.storageDir = storageDir;
    this.prefsPath = path.join(storageDir, 'neko_prefs.json');
    this.customAssetsDir = path.join(storageDir, 'custom_assets');
    this.prefs = this.load();
  }

  ensureDirs() {
    fs.mkdirSync(this.storageDir, { recursive: true });
    fs.mkdirSync(this.customAssetsDir, { recursive: true });
  }

  load() {
    try {
      if (fs.existsSync(this.prefsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.prefsPath, 'utf8'));
        return normalizePrefs(parsed);
      }
    } catch {}
    return normalizePrefs(DEFAULT_PREFS);
  }

  get() {
    return {
      ...this.prefs,
      customDialogues: [...this.prefs.customDialogues],
      customFrames: { ...this.prefs.customFrames }
    };
  }

  save(patch = {}) {
    const merged = {
      ...this.prefs,
      ...patch,
      customFrames: patch.customFrames
        ? { ...this.prefs.customFrames, ...patch.customFrames }
        : this.prefs.customFrames
    };
    this.prefs = normalizePrefs(merged);
    try {
      this.ensureDirs();
      const tmp = `${this.prefsPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(this.prefs, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.prefsPath);
    } catch {}
    return this.get();
  }

  importCustomAsset(srcFilePath, prefix) {
    if (!srcFilePath || !fs.existsSync(srcFilePath)) return '';
    this.ensureDirs();
    const ext = path.extname(srcFilePath).toLowerCase() || '.bin';
    const destName = `${prefix}_${Date.now()}${ext}`;
    const destPath = path.join(this.customAssetsDir, destName);
    fs.copyFileSync(srcFilePath, destPath);
    return destPath;
  }

  resetCustomFrames(frameKey = '') {
    const next = { ...this.prefs.customFrames };
    if (frameKey && FRAME_KEYS.includes(frameKey)) {
      next[frameKey] = '';
    } else {
      for (const k of FRAME_KEYS) next[k] = '';
    }
    return this.save({ customFrames: next });
  }
}

module.exports = {
  PrefsStore,
  DEFAULT_PREFS,
  FRAME_KEYS,
  BUILTIN_SKINS,
  SOUND_SETS,
  normalizePrefs
};
