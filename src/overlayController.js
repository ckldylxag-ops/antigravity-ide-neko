'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { FRAME_KEYS } = require('./prefsStore');

const SOUND_FILES = [
  'boing_press',
  'boing_release',
  'nya_press',
  'nya_release',
  'duck_press',
  'duck_release',
  'combo_chime',
  'review_alert'
];

class OverlayController {
  constructor(extensionPath, prefsStore, callbacks = {}) {
    this.extensionPath = extensionPath;
    this.prefsStore = prefsStore;
    this.callbacks = callbacks;
    this.child = null;
    this.ready = false;
    this.enabled = false;
    this.lastSnapshot = null;
    this.stdoutBuffer = '';
    this.disposed = false;
  }

  isSupported() {
    return process.platform === 'win32';
  }

  isRunning() {
    return Boolean(this.child && !this.child.killed);
  }

  _resolveFramePaths(prefs) {
    const skin = prefs.skin === 'heterochromia' ? 'heterochromia' : 'purple';
    const pngDir = path.join(this.extensionPath, 'media', 'frames_png', skin);
    const webpDir = skin === 'heterochromia'
      ? path.join(this.extensionPath, 'media', 'skins', 'heterochromia')
      : path.join(this.extensionPath, 'media', 'frames');

    const out = {};
    for (const k of FRAME_KEYS) {
      const custom = prefs.customFrames?.[k];
      if (custom && fs.existsSync(custom)) {
        out[k] = custom;
        continue;
      }
      const pngPath = path.join(pngDir, `${k}.png`);
      if (fs.existsSync(pngPath)) {
        out[k] = pngPath;
      } else {
        const webpPath = path.join(webpDir, `${k}.webp`);
        if (fs.existsSync(webpPath)) out[k] = webpPath;
      }
    }
    return out;
  }

  _resolveSoundPaths() {
    const soundsDir = path.join(this.extensionPath, 'media', 'sounds');
    const out = {};
    for (const name of SOUND_FILES) {
      const fp = path.join(soundsDir, `${name}.wav`);
      if (fs.existsSync(fp)) out[name] = fp;
    }
    return out;
  }

  start(initialSnapshot = null) {
    if (this.disposed || !this.isSupported()) return false;
    this.enabled = true;
    if (initialSnapshot) this.lastSnapshot = initialSnapshot;
    if (this.isRunning()) {
      this.sync(this.lastSnapshot);
      return true;
    }

    const scriptPath = path.join(this.extensionPath, 'native', 'neko_overlay.ps1');
    if (!fs.existsSync(scriptPath)) return false;

    this.ready = false;
    this.stdoutBuffer = '';

    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-STA',
        '-WindowStyle', 'Hidden',
        '-ExecutionPolicy', 'Bypass',
        '-File', scriptPath,
        '-ParentPid', String(process.pid)
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      }
    );

    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.stdoutBuffer += chunk;
      let nl;
      while ((nl = this.stdoutBuffer.indexOf('\n')) >= 0) {
        const line = this.stdoutBuffer.slice(0, nl).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
        if (line) this._handleMessage(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (errText) => {
      const trimmed = errText.trim();
      if (trimmed) console.error('[antigravity-ide-neko overlay]', trimmed);
    });

    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        if (this.callbacks.onStatusChanged) this.callbacks.onStatusChanged(false);
      }
    });

    child.on('error', (err) => {
      console.error('[antigravity-ide-neko overlay spawn error]', err);
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        if (this.callbacks.onStatusChanged) this.callbacks.onStatusChanged(false);
      }
    });

    return true;
  }

  stop() {
    this.enabled = false;
    this.ready = false;
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(JSON.stringify({ type: 'quit' }) + '\n');
        child.stdin.end();
      }
    } catch {}
    setTimeout(() => {
      try {
        if (!child.killed) child.kill();
      } catch {}
    }, 600);
    if (this.callbacks.onStatusChanged) this.callbacks.onStatusChanged(false);
  }

  resetPosition() {
    this.prefsStore.save({ overlayX: null, overlayY: null });
    this._send({ type: 'resetPos' });
  }

  sync(snapshot = null) {
    if (snapshot) this.lastSnapshot = snapshot;
    if (!this.isRunning() || !this.ready) return;
    const prefs = this.prefsStore.get();
    this._send({
      type: 'sync',
      prefs,
      frames: this._resolveFramePaths(prefs),
      sounds: this._resolveSoundPaths(),
      snapshot: this.lastSnapshot
    });
  }

  _send(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
    } catch {}
  }

  _handleMessage(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.event === 'ready') {
      this.ready = true;
      if (this.callbacks.onStatusChanged) this.callbacks.onStatusChanged(true);
      this.sync(this.lastSnapshot);
      return;
    }

    if (msg.event === 'moved') {
      const x = Number(msg.x);
      const y = Number(msg.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        this.prefsStore.save({ overlayX: Math.round(x), overlayY: Math.round(y) });
      }
      return;
    }

    if (msg.event === 'pat') {
      const cur = this.prefsStore.get();
      const next = Math.max(cur.patCount + 1, Number(msg.patCount) || 0);
      const updated = this.prefsStore.save({ patCount: next });
      if (this.callbacks.onPrefsChanged) this.callbacks.onPrefsChanged(updated, { skipOverlaySync: true });
      return;
    }

    if (msg.event === 'savePrefs' && msg.patch && typeof msg.patch === 'object') {
      const updated = this.prefsStore.save(msg.patch);
      this.sync(this.lastSnapshot);
      if (this.callbacks.onPrefsChanged) this.callbacks.onPrefsChanged(updated, { skipOverlaySync: true });
      return;
    }

    if (msg.event === 'command' && typeof msg.command === 'string') {
      if (this.callbacks.onCommand) this.callbacks.onCommand(msg.command);
    }
  }

  dispose() {
    this.disposed = true;
    this.stop();
  }
}

module.exports = {
  OverlayController
};
