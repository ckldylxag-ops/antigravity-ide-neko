'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_OWNER_STALE_MS = 10000;
const DEFAULT_SLOT_STALE_MS = 12000;
const LOCK_STALE_MS = 3000;

function defaultIsPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const text = JSON.stringify(payload, null, 2) + '\n';
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      // Fallback for transient Windows EPERM/EBUSY during concurrent readers
      fs.writeFileSync(filePath, text, 'utf8');
      try { fs.unlinkSync(tmp); } catch {}
    }
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    try { fs.writeFileSync(filePath, text, 'utf8'); } catch {}
  }
}

function withFileLock(lockPath, fn) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') break;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      // Brief spin-wait (non-blocking tiny retry window)
      const waitUntil = Date.now() + 8;
      while (Date.now() < waitUntil) { /* busy wait <8ms */ }
    }
  }
  try {
    return fn(fd !== null);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

class OverlayCoordinator {
  constructor(storageDir, options = {}) {
    this.storageDir = storageDir;
    this.pid = Number(options.pid) || process.pid;
    this.windowId = options.windowId || `${this.pid}-${crypto.randomBytes(4).toString('hex')}`;
    this.isPidAlive = typeof options.isPidAlive === 'function' ? options.isPidAlive : defaultIsPidAlive;
    this.ownerStaleMs = Number(options.ownerStaleMs) || DEFAULT_OWNER_STALE_MS;
    this.slotStaleMs = Number(options.slotStaleMs) || DEFAULT_SLOT_STALE_MS;

    this.ownerPath = path.join(storageDir, 'overlay_owner.json');
    this.ownerLockPath = path.join(storageDir, 'overlay_owner.lock');
    this.focusedPath = path.join(storageDir, 'focused_window.json');
    this.slotsPath = path.join(storageDir, 'overlay_slots.json');
    this.slotsLockPath = path.join(storageDir, 'overlay_slots.lock');

    this._isOwner = false;
    this._slotIndex = 0;
    this._hasSlot = false;
    this._activeWindowCount = 1;
  }

  _isRecordLive(rec, staleMs, nowMs) {
    if (!rec || typeof rec !== 'object') return false;
    if (!rec.windowId || !this.isPidAlive(rec.pid)) return false;
    const hb = Number(rec.heartbeatMs) || 0;
    if (hb <= 0 || nowMs - hb > staleMs) return false;
    return true;
  }

  // ---- Single-Overlay Mode: Owner Election & Failover ----

  getOwnerInfo(nowMs = Date.now()) {
    const rec = readJsonSafe(this.ownerPath);
    if (!this._isRecordLive(rec, this.ownerStaleMs, nowMs)) return null;
    return rec;
  }

  isAnyLiveOwner(nowMs = Date.now()) {
    return Boolean(this.getOwnerInfo(nowMs));
  }

  isOwner() {
    return this._isOwner;
  }

  tryAcquireOrRenewOwner(nowMs = Date.now()) {
    const current = readJsonSafe(this.ownerPath);
    if (current && current.windowId === this.windowId) {
      const renewed = {
        ...current,
        pid: this.pid,
        heartbeatMs: nowMs
      };
      writeJsonAtomic(this.ownerPath, renewed);
      this._isOwner = true;
      return { isOwner: true, owner: renewed, acquiredNow: false };
    }

    if (this._isRecordLive(current, this.ownerStaleMs, nowMs)) {
      this._isOwner = false;
      return { isOwner: false, owner: current, acquiredNow: false };
    }

    return withFileLock(this.ownerLockPath, (locked) => {
      const latest = readJsonSafe(this.ownerPath);
      if (latest && latest.windowId !== this.windowId && this._isRecordLive(latest, this.ownerStaleMs, nowMs)) {
        this._isOwner = false;
        return { isOwner: false, owner: latest, acquiredNow: false };
      }
      if (!locked && latest && latest.windowId !== this.windowId) {
        this._isOwner = false;
        return { isOwner: false, owner: latest, acquiredNow: false };
      }
      const nextOwner = {
        windowId: this.windowId,
        pid: this.pid,
        acquiredAt: nowMs,
        heartbeatMs: nowMs
      };
      writeJsonAtomic(this.ownerPath, nextOwner);
      this._isOwner = true;
      return { isOwner: true, owner: nextOwner, acquiredNow: true };
    });
  }

  releaseOwner() {
    this._isOwner = false;
    withFileLock(this.ownerLockPath, () => {
      const current = readJsonSafe(this.ownerPath);
      if (current && current.windowId === this.windowId) {
        try { fs.unlinkSync(this.ownerPath); } catch {}
      }
    });
  }

  // ---- Last-Focused IDE Window Tracking (Sticky Across Unfocus) ----

  reportFocusedWindow(info = {}, options = {}, nowMs = Date.now()) {
    const current = readJsonSafe(this.focusedPath);
    const currentAlive = Boolean(current && current.windowId && this.isPidAlive(current.pid));

    if (options.onlyIfCurrentSelf) {
      if (!current || current.windowId !== this.windowId) {
        return currentAlive ? current : null;
      }
    }
    if (options.onlyIfMissingOrDead && currentAlive) {
      return current;
    }

    const next = {
      windowId: this.windowId,
      pid: this.pid,
      workspaceFolders: Array.isArray(info.workspaceFolders)
        ? info.workspaceFolders.filter((p) => typeof p === 'string' && p.trim())
        : [],
      workspaceName: typeof info.workspaceName === 'string' ? info.workspaceName.trim() : '',
      selectedConvId: typeof info.selectedConvId === 'string' ? info.selectedConvId.trim().toLowerCase() : '',
      focusedAt: nowMs
    };
    writeJsonAtomic(this.focusedPath, next);
    return next;
  }

  readFocusedWindow() {
    const rec = readJsonSafe(this.focusedPath);
    if (!rec || typeof rec !== 'object' || !rec.windowId) return null;
    if (!this.isPidAlive(rec.pid)) return null;
    return {
      windowId: String(rec.windowId),
      pid: Number(rec.pid),
      workspaceFolders: Array.isArray(rec.workspaceFolders) ? rec.workspaceFolders : [],
      workspaceName: typeof rec.workspaceName === 'string' ? rec.workspaceName : '',
      selectedConvId: typeof rec.selectedConvId === 'string' ? rec.selectedConvId : '',
      focusedAt: Number(rec.focusedAt) || 0
    };
  }

  // ---- Multi-Overlay Mode: Staggered Slot Allocation ----

  claimOrRenewSlot(meta = {}, nowMs = Date.now()) {
    return withFileLock(this.slotsLockPath, () => {
      const raw = readJsonSafe(this.slotsPath);
      const oldSlots = raw && typeof raw.slots === 'object' && raw.slots ? raw.slots : {};
      const liveSlots = {};
      let mySlot = -1;

      for (const [k, rec] of Object.entries(oldSlots)) {
        const idx = Number(k);
        if (!Number.isInteger(idx) || idx < 0) continue;
        if (rec && rec.windowId === this.windowId) {
          mySlot = idx;
          continue;
        }
        if (this._isRecordLive(rec, this.slotStaleMs, nowMs)) {
          liveSlots[String(idx)] = rec;
        }
      }

      if (mySlot < 0) {
        let candidate = 0;
        while (Object.prototype.hasOwnProperty.call(liveSlots, String(candidate))) {
          candidate++;
        }
        mySlot = candidate;
      }

      liveSlots[String(mySlot)] = {
        windowId: this.windowId,
        pid: this.pid,
        workspaceKey: typeof meta.workspaceKey === 'string' ? meta.workspaceKey : '',
        workspaceName: typeof meta.workspaceName === 'string' ? meta.workspaceName : '',
        heartbeatMs: nowMs
      };

      writeJsonAtomic(this.slotsPath, { slots: liveSlots, updatedAt: nowMs });
      this._slotIndex = mySlot;
      this._hasSlot = true;
      this._activeWindowCount = Object.keys(liveSlots).length;
      return {
        slotIndex: mySlot,
        activeWindowCount: this._activeWindowCount
      };
    });
  }

  releaseSlot() {
    if (!this._hasSlot) return;
    this._hasSlot = false;
    withFileLock(this.slotsLockPath, () => {
      const raw = readJsonSafe(this.slotsPath);
      const oldSlots = raw && typeof raw.slots === 'object' && raw.slots ? raw.slots : {};
      const nextSlots = {};
      let changed = false;
      for (const [k, rec] of Object.entries(oldSlots)) {
        if (rec && rec.windowId === this.windowId) {
          changed = true;
          continue;
        }
        nextSlots[k] = rec;
      }
      if (changed) {
        writeJsonAtomic(this.slotsPath, { slots: nextSlots, updatedAt: Date.now() });
      }
    });
  }

  getSlotIndex() {
    return this._slotIndex;
  }

  getActiveWindowCount() {
    return this._activeWindowCount;
  }

  dispose() {
    this.releaseOwner();
    this.releaseSlot();
  }
}

module.exports = {
  OverlayCoordinator,
  defaultIsPidAlive
};
