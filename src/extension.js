'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { TranscriptEngine } = require('./transcriptEngine');
const { PrefsStore } = require('./prefsStore');
const { StatusBarController } = require('./statusBarController');
const { NekoSidebarProvider } = require('./nekoSidebarProvider');
const { ObserverPanelProvider } = require('./observerPanelProvider');
const { OverlayController } = require('./overlayController');
const { OverlayCoordinator } = require('./overlayCoordinator');

const SINGLE_OVERLAY_MUTEX = 'Local\\AntigravityIdeNekoOverlay_Single';
const TRANSCRIPT_REL_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\\/]\.system_generated[\\/]logs[\\/]transcript\.jsonl$/i;
const ANNOTATION_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pbtxt$/i;
const WATCHED_COORD_FILES = new Set([
  'focused_window.json',
  'overlay_owner.json',
  'overlay_slots.json',
  'neko_prefs.json'
]);

function readConfig() {
  const cfg = vscode.workspace.getConfiguration('antigravityNeko');
  const rawMode = String(cfg.get('multiWindowOverlayMode', 'single') || 'single').trim().toLowerCase();
  return {
    appDataDir: cfg.get('appDataDir', ''),
    pollIntervalMs: Math.max(800, Math.min(15000, Number(cfg.get('pollIntervalMs', 2000)) || 2000)),
    showStatusBar: Boolean(cfg.get('showStatusBar', true)),
    statusBarPriority: Number(cfg.get('statusBarPriority', 100)) || 100,
    defaultContextWindow: Math.max(0, Number(cfg.get('defaultContextWindow', 0)) || 0),
    matchWorkspaceFirst: Boolean(cfg.get('matchWorkspaceFirst', true)),
    enableFloatingOverlay: Boolean(cfg.get('enableFloatingOverlay', true)),
    multiWindowOverlayMode: rawMode === 'multi' ? 'multi' : 'single'
  };
}

function getWorkspacePaths() {
  const folders = vscode.workspace.workspaceFolders || [];
  return folders.map((f) => f.uri.fsPath).filter(Boolean);
}

function getWorkspaceLabel() {
  const folders = getWorkspacePaths();
  if (!folders.length) return '';
  return path.basename(folders[0]) || '';
}

function activate(context) {
  const cfg = readConfig();
  const storageDir = context.globalStorageUri.fsPath;
  const prefsStore = new PrefsStore(storageDir);
  prefsStore.ensureDirs();

  const coordinator = new OverlayCoordinator(storageDir);
  const engine = new TranscriptEngine({
    appDataDir: cfg.appDataDir,
    defaultContextWindow: cfg.defaultContextWindow,
    matchWorkspaceFirst: cfg.matchWorkspaceFirst,
    workspaceFolders: getWorkspacePaths()
  });

  const statusBar = new StatusBarController(cfg.statusBarPriority);
  statusBar.setVisible(cfg.showStatusBar);

  const observerPanel = new ObserverPanelProvider(context, engine, prefsStore);

  let lastSnapshot = null;
  let lastOverlaySnapshot = null;
  let lastHandledResetSeq = prefsStore.get().overlayResetSeq || 0;
  let pollTimer = null;
  let heartbeatTimer = null;
  let waitCheckTimer = null;
  let storageWatcher = null;
  let storageDebounceTimer = null;
  const brainWatchers = new Map();
  const annotationWatchers = new Map();
  const pendingWatchedConvs = new Map();
  let watchNeedsFullRefresh = false;
  let transcriptDebounceTimer = null;

  function getWindowContextInfo() {
    return {
      workspaceFolders: getWorkspacePaths(),
      workspaceName: getWorkspaceLabel(),
      selectedConvId: prefsStore.get().selectedConvId || ''
    };
  }

  function getLatestSnapshot(forceRefresh = false, skipRefresh = false) {
    if (forceRefresh) engine.refresh(true);
    const preferredConvId = prefsStore.get().selectedConvId || '';
    lastSnapshot = engine.getSnapshot(preferredConvId, Date.now(), {
      skipRefresh: Boolean(forceRefresh || skipRefresh)
    });
    return lastSnapshot;
  }

  function buildOverlayPayload(localSnap, mode, skipRefresh = false) {
    if (mode === 'multi') {
      return {
        snap: localSnap,
        windowLabel: getWorkspaceLabel(),
        activeWindowCount: coordinator.getActiveWindowCount()
      };
    }

    // Single-overlay Mode A: follow the last-focused live Antigravity IDE window
    // (if all IDE windows lose focus, focused_window.json keeps the previous IDE window intact)
    const focused = coordinator.readFocusedWindow();
    const myFolders = getWorkspacePaths();
    const effectiveFolders = focused ? focused.workspaceFolders : myFolders;
    const preferredConvId = focused
      ? (focused.selectedConvId || '')
      : (prefsStore.get().selectedConvId || '');
    const ovSnap = engine.getSnapshot(preferredConvId, Date.now(), {
      workspaceFoldersOverride: effectiveFolders,
      aggregateBackgroundThinking: true,
      skipRefresh: Boolean(skipRefresh)
    });
    const windowLabel = (focused && focused.workspaceName)
      || ovSnap?.active?.projectName
      || getWorkspaceLabel();

    return {
      snap: ovSnap,
      windowLabel,
      activeWindowCount: 1
    };
  }

  let sidebarProvider = null;
  let overlay = null;

  function isEffectiveOverlayActive(cfgOverride = null) {
    if (!overlay || !overlay.isSupported()) return false;
    if (overlay.isRunning()) return true;
    const c = cfgOverride || readConfig();
    if (c.multiWindowOverlayMode !== 'single') return false;
    return Boolean(c.enableFloatingOverlay && prefsStore.get().overlayEnabled && coordinator.isAnyLiveOwner());
  }

  function reconcileOverlay(localSnap = null, cfgOverride = null, opts = {}) {
    if (!overlay || !overlay.isSupported()) return;
    const c = cfgOverride || readConfig();
    const prefs = prefsStore.get();
    const wantOverlay = Boolean(c.enableFloatingOverlay && prefs.overlayEnabled);

    if (!wantOverlay) {
      if (overlay.isRunning()) overlay.stop();
      coordinator.releaseOwner();
      coordinator.releaseSlot();
      return;
    }

    const baseSnap = localSnap || lastSnapshot || getLatestSnapshot(false);

    if (c.multiWindowOverlayMode === 'multi') {
      coordinator.releaseOwner();
      const wsFolders = getWorkspacePaths();
      const slotInfo = coordinator.claimOrRenewSlot({
        workspaceKey: wsFolders.join('|'),
        workspaceName: getWorkspaceLabel()
      });
      const payload = buildOverlayPayload(baseSnap, 'multi', Boolean(opts.skipRefresh));
      lastOverlaySnapshot = payload.snap;
      const launchOpts = {
        mode: 'multi',
        mutexName: '',
        slotIndex: slotInfo.slotIndex,
        windowLabel: payload.windowLabel,
        activeWindowCount: slotInfo.activeWindowCount
      };
      if (!overlay.isRunning() || overlay.mode !== 'multi' || overlay.slotIndex !== slotInfo.slotIndex) {
        overlay.start(payload.snap, launchOpts);
      } else if (!opts.skipOverlaySync) {
        overlay.sync(payload.snap, {
          windowLabel: payload.windowLabel,
          activeWindowCount: slotInfo.activeWindowCount
        });
      }
      return;
    }

    // Mode A (default): single floating catgirl across all Antigravity IDE windows
    coordinator.releaseSlot();
    const election = coordinator.tryAcquireOrRenewOwner();
    if (election.isOwner) {
      const payload = buildOverlayPayload(baseSnap, 'single', Boolean(opts.skipRefresh));
      lastOverlaySnapshot = payload.snap;
      const launchOpts = {
        mode: 'single',
        mutexName: SINGLE_OVERLAY_MUTEX,
        slotIndex: 0,
        windowLabel: payload.windowLabel,
        activeWindowCount: 1
      };
      if (!overlay.isRunning() || overlay.mode !== 'single' || overlay.mutexName !== SINGLE_OVERLAY_MUTEX) {
        lastHandledResetSeq = prefs.overlayResetSeq || 0;
        overlay.start(payload.snap, launchOpts);
      } else {
        if ((prefs.overlayResetSeq || 0) > lastHandledResetSeq) {
          lastHandledResetSeq = prefs.overlayResetSeq || 0;
          overlay.resetPosition();
        }
        if (!opts.skipOverlaySync) {
          overlay.sync(payload.snap, {
            windowLabel: payload.windowLabel,
            activeWindowCount: 1
          });
        }
      }
    } else if (overlay.isRunning()) {
      overlay.stop();
    }
  }

  function broadcastAll(snap, prefsOverride = null, opts = {}) {
    const s = snap || lastSnapshot || getLatestSnapshot(false);
    const p = prefsOverride || prefsStore.get();
    statusBar.update(s);
    reconcileOverlay(s, null, opts);
    if (sidebarProvider) sidebarProvider.postUpdate(s, p, false, isEffectiveOverlayActive());
    if (observerPanel.panel) observerPanel.pushData(false);
  }

  overlay = new OverlayController(context.extensionPath, prefsStore, {
    onStatusChanged: () => {
      if (sidebarProvider) sidebarProvider.postUpdate(lastSnapshot, prefsStore.get(), false, isEffectiveOverlayActive());
    },
    onAlreadyRunning: () => {
      if (coordinator.isOwner()) coordinator.releaseOwner();
      if (sidebarProvider) sidebarProvider.postUpdate(lastSnapshot, prefsStore.get(), false, isEffectiveOverlayActive());
    },
    onPrefsChanged: (updated, opts = {}) => {
      broadcastAll(lastSnapshot, updated, opts);
    },
    onCommand: (cmd) => {
      const targetConvId = lastOverlaySnapshot?.activeConvId || lastSnapshot?.activeConvId || '';
      if (cmd === 'openObserver') {
        observerPanel.open('observer', targetConvId);
      } else if (cmd === 'openHeatmap') {
        observerPanel.open('heatmap', targetConvId);
      } else if (cmd === 'focusPet') {
        vscode.commands.executeCommand('antigravityNeko.focusPet');
      } else if (cmd === 'toggleSound') {
        vscode.commands.executeCommand('antigravityNeko.toggleSound');
      } else if (cmd === 'switchSkin') {
        vscode.commands.executeCommand('antigravityNeko.switchSkin');
      } else if (cmd === 'hideOverlay') {
        overlay.stop();
        coordinator.releaseOwner();
        coordinator.releaseSlot();
        const updated = prefsStore.save({ overlayEnabled: false });
        if (sidebarProvider) sidebarProvider.postUpdate(lastSnapshot, updated, false, false);
        vscode.window.setStatusBarMessage('🙈 已隐藏全屏透明猫娘浮窗（可在状态栏或侧边栏随时重新开启）', 3500);
      }
    }
  });

  sidebarProvider = new NekoSidebarProvider(context, prefsStore, {
    getSnapshot: () => lastSnapshot || getLatestSnapshot(false),
    getOverlayRunning: () => isEffectiveOverlayActive(),
    isOverlaySupported: () => overlay.isSupported(),
    onRefresh: () => tick(true),
    onPrefsChanged: (updated) => {
      // Keep focused_window.json's selectedConvId in sync if this window is the active focus owner
      coordinator.reportFocusedWindow(getWindowContextInfo(), { onlyIfCurrentSelf: true });
      const snap = getLatestSnapshot(false);
      broadcastAll(snap, updated);
    },
    onOpenObserver: () => observerPanel.open('observer', lastSnapshot?.activeConvId || ''),
    onOpenHeatmap: () => observerPanel.open('heatmap', lastSnapshot?.activeConvId || ''),
    onToggleOverlay: () => vscode.commands.executeCommand('antigravityNeko.toggleOverlay'),
    onResetOverlayPos: () => vscode.commands.executeCommand('antigravityNeko.resetOverlayPos')
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('antigravityNeko.petView', sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    statusBar,
    observerPanel,
    overlay,
    coordinator
  );

  function scheduleNextWaitCheck() {
    if (waitCheckTimer) {
      clearTimeout(waitCheckTimer);
      waitCheckTimer = null;
    }
    const nextMs = engine.getNextWaitDelayMs(Date.now());
    if (nextMs === null) return;
    const delay = Math.max(30, Math.min(nextMs + 25, readConfig().pollIntervalMs));
    waitCheckTimer = setTimeout(() => {
      waitCheckTimer = null;
      tick(true);
    }, delay);
  }

  function pushSnapshot(skipRefresh = false) {
    prefsStore.reloadIfChanged();
    const snap = getLatestSnapshot(false, skipRefresh);
    statusBar.update(snap);
    reconcileOverlay(snap, null, { skipRefresh: true });
    sidebarProvider.postUpdate(snap, prefsStore.get(), false, isEffectiveOverlayActive());
    if (observerPanel.panel) {
      observerPanel.pushData(false);
    }
    scheduleNextWaitCheck();
  }

  function flushWatchedTranscripts() {
    const needsFull = watchNeedsFullRefresh;
    watchNeedsFullRefresh = false;
    const batch = [...pendingWatchedConvs.entries()];
    pendingWatchedConvs.clear();

    if (needsFull) {
      tick(true);
      return;
    }

    let anyChanged = false;
    for (const [convId, appDir] of batch) {
      try {
        if (engine.refreshConversation(convId, appDir)) anyChanged = true;
      } catch {}
    }

    if (anyChanged || !lastSnapshot) {
      try {
        pushSnapshot(true);
      } catch (err) {
        console.error('[antigravity-ide-neko] watch update error:', err);
      }
    }
  }

  function scheduleWatchedFlush() {
    if (transcriptDebounceTimer) clearTimeout(transcriptDebounceTimer);
    transcriptDebounceTimer = setTimeout(() => {
      transcriptDebounceTimer = null;
      flushWatchedTranscripts();
    }, 50);
  }

  function closeBrainWatchers() {
    for (const watcher of brainWatchers.values()) {
      try { watcher.close(); } catch {}
    }
    brainWatchers.clear();
    for (const watcher of annotationWatchers.values()) {
      try { watcher.close(); } catch {}
    }
    annotationWatchers.clear();
  }

  function syncBrainWatchers(forceReset = false) {
    if (forceReset) closeBrainWatchers();
    const appDirs = engine.resolveAppDataDirs();
    const desired = new Set(appDirs);

    for (const [dir, watcher] of [...brainWatchers.entries()]) {
      if (!desired.has(dir)) {
        try { watcher.close(); } catch {}
        brainWatchers.delete(dir);
      }
    }
    for (const [dir, watcher] of [...annotationWatchers.entries()]) {
      if (!desired.has(dir)) {
        try { watcher.close(); } catch {}
        annotationWatchers.delete(dir);
      }
    }

    for (const appDir of appDirs) {
      if (!brainWatchers.has(appDir)) {
        const brainDir = path.join(appDir, 'brain');
        try {
          const watcher = fs.watch(brainDir, { recursive: true, persistent: false }, (_eventType, filename) => {
            if (filename) {
              const m = TRANSCRIPT_REL_RE.exec(String(filename));
              if (!m) return;
              pendingWatchedConvs.set(m[1].toLowerCase(), appDir);
            } else {
              watchNeedsFullRefresh = true;
            }
            scheduleWatchedFlush();
          });
          watcher.on('error', () => {
            try { watcher.close(); } catch {}
            if (brainWatchers.get(appDir) === watcher) brainWatchers.delete(appDir);
          });
          brainWatchers.set(appDir, watcher);
        } catch {
          // Fallback to periodic pollIntervalMs on platforms/filesystems without recursive fs.watch
        }
      }

      if (!annotationWatchers.has(appDir)) {
        const annDir = path.join(appDir, 'annotations');
        try {
          if (fs.existsSync(annDir)) {
            const annWatcher = fs.watch(annDir, { persistent: false }, (_eventType, filename) => {
              if (!filename) return;
              const m = ANNOTATION_FILE_RE.exec(String(filename));
              if (!m) return;
              pendingWatchedConvs.set(m[1].toLowerCase(), appDir);
              scheduleWatchedFlush();
            });
            annWatcher.on('error', () => {
              try { annWatcher.close(); } catch {}
              if (annotationWatchers.get(appDir) === annWatcher) annotationWatchers.delete(appDir);
            });
            annotationWatchers.set(appDir, annWatcher);
          }
        } catch {}
      }
    }
  }

  function tick(forceRefresh = false) {
    try {
      if (brainWatchers.size === 0 || annotationWatchers.size === 0) syncBrainWatchers(false);
      prefsStore.reloadIfChanged();
      const snap = getLatestSnapshot(forceRefresh, false);
      statusBar.update(snap);
      reconcileOverlay(snap, null, { skipRefresh: true });
      sidebarProvider.postUpdate(snap, prefsStore.get(), false, isEffectiveOverlayActive());
      if (observerPanel.panel) {
        observerPanel.pushData(false);
      }
      scheduleNextWaitCheck();
    } catch (err) {
      console.error('[antigravity-ide-neko] poll error:', err);
    }
  }

  function resetPollTimer() {
    if (pollTimer) clearInterval(pollTimer);
    const interval = readConfig().pollIntervalMs;
    pollTimer = setInterval(() => tick(false), interval);
  }

  function startCoordinatorHeartbeatAndWatch() {
    heartbeatTimer = setInterval(() => {
      try {
        const prefsChanged = prefsStore.reloadIfChanged();
        reconcileOverlay(lastSnapshot);
        if (prefsChanged && sidebarProvider) {
          sidebarProvider.postUpdate(lastSnapshot, prefsStore.get(), false, isEffectiveOverlayActive());
        }
      } catch {}
    }, 3000);

    try {
      storageWatcher = fs.watch(storageDir, { persistent: false }, (_eventType, filename) => {
        if (filename && !WATCHED_COORD_FILES.has(String(filename))) return;
        if (storageDebounceTimer) clearTimeout(storageDebounceTimer);
        storageDebounceTimer = setTimeout(() => {
          storageDebounceTimer = null;
          try {
            const prefsChanged = prefsStore.reloadIfChanged();
            reconcileOverlay(lastSnapshot || getLatestSnapshot(false));
            if (prefsChanged && sidebarProvider) {
              sidebarProvider.postUpdate(lastSnapshot, prefsStore.get(), false, isEffectiveOverlayActive());
            }
          } catch {}
        }, 120);
      });
      storageWatcher.on('error', () => { /* fallback to heartbeat/poll timers */ });
    } catch {
      storageWatcher = null;
    }
  }

  // Record initial focus: if focused right now take focus immediately; otherwise seed only if no live focused window exists
  coordinator.reportFocusedWindow(getWindowContextInfo(), {
    onlyIfMissingOrDead: !vscode.window.state.focused
  });

  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((winState) => {
      // Only update focused_window.json when an Antigravity IDE window GAINS focus.
      // When all IDE windows lose focus (e.g. user switches to browser), keep the last focused IDE window intact!
      if (winState && winState.focused) {
        coordinator.reportFocusedWindow(getWindowContextInfo());
        reconcileOverlay(lastSnapshot || getLatestSnapshot(false));
      }
    }),
    vscode.commands.registerCommand('antigravityNeko.openObserver', () => {
      observerPanel.open('observer', lastSnapshot?.activeConvId || '');
    }),
    vscode.commands.registerCommand('antigravityNeko.openHeatmap', () => {
      observerPanel.open('heatmap', lastSnapshot?.activeConvId || '');
    }),
    vscode.commands.registerCommand('antigravityNeko.focusPet', async () => {
      await vscode.commands.executeCommand('antigravityNeko.petView.focus');
    }),
    vscode.commands.registerCommand('antigravityNeko.refresh', () => {
      tick(true);
      vscode.window.setStatusBarMessage('🐱 猫娘观察台数据已刷新', 2000);
    }),
    vscode.commands.registerCommand('antigravityNeko.toggleSound', () => {
      const cur = prefsStore.get();
      const updated = prefsStore.save({ soundEnabled: !cur.soundEnabled });
      broadcastAll(lastSnapshot, updated);
      vscode.window.setStatusBarMessage(
        updated.soundEnabled ? '🔊 猫娘音效已开启' : '🔇 猫娘音效已静音',
        2000
      );
    }),
    vscode.commands.registerCommand('antigravityNeko.switchSkin', () => {
      const cur = prefsStore.get();
      const nextSkin = cur.skin === 'purple' ? 'heterochromia' : 'purple';
      const updated = prefsStore.save({ skin: nextSkin });
      broadcastAll(lastSnapshot, updated);
      vscode.window.setStatusBarMessage(
        nextSkin === 'heterochromia' ? '💗💛 已切换为粉金异瞳皮肤' : '💜 已切换为经典紫瞳皮肤',
        2000
      );
    }),
    vscode.commands.registerCommand('antigravityNeko.toggleOverlay', () => {
      if (!overlay.isSupported()) {
        vscode.window.showInformationMessage('全屏透明桌面浮窗目前支持 Windows 系统，其他平台请使用侧边栏猫娘面板。');
        return;
      }
      prefsStore.reloadIfChanged();
      const currentlyActive = isEffectiveOverlayActive();
      if (currentlyActive) {
        if (overlay.isRunning()) overlay.stop();
        coordinator.releaseOwner();
        coordinator.releaseSlot();
        const updated = prefsStore.save({ overlayEnabled: false });
        sidebarProvider.postUpdate(lastSnapshot, updated, false, false);
        vscode.window.setStatusBarMessage('🙈 全屏透明猫娘浮窗已隐藏', 2500);
      } else {
        const updated = prefsStore.save({ overlayEnabled: true });
        reconcileOverlay(lastSnapshot || getLatestSnapshot(false));
        sidebarProvider.postUpdate(lastSnapshot, updated, false, isEffectiveOverlayActive());
        vscode.window.setStatusBarMessage('🐱 全屏透明猫娘浮窗已启动（可全屏幕任意拖拽）', 3000);
      }
    }),
    vscode.commands.registerCommand('antigravityNeko.resetOverlayPos', () => {
      if (overlay.isRunning()) {
        overlay.resetPosition();
      } else {
        const cur = prefsStore.get();
        prefsStore.save({ overlayX: null, overlayY: null, overlayResetSeq: (cur.overlayResetSeq || 0) + 1 });
      }
      vscode.window.setStatusBarMessage('📍 猫娘浮窗已归位到默认角落', 2000);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('antigravityNeko')) return;
      const nextCfg = readConfig();
      engine.updateOptions({
        appDataDir: nextCfg.appDataDir,
        defaultContextWindow: nextCfg.defaultContextWindow,
        matchWorkspaceFirst: nextCfg.matchWorkspaceFirst
      });
      statusBar.setVisible(nextCfg.showStatusBar);
      syncBrainWatchers(true);
      reconcileOverlay(lastSnapshot || getLatestSnapshot(false), nextCfg);
      resetPollTimer();
      tick(true);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      engine.updateOptions({ workspaceFolders: getWorkspacePaths() });
      coordinator.reportFocusedWindow(getWindowContextInfo(), { onlyIfCurrentSelf: !vscode.window.state.focused });
      tick(true);
    }),
    {
      dispose: () => {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (waitCheckTimer) {
          clearTimeout(waitCheckTimer);
          waitCheckTimer = null;
        }
        if (transcriptDebounceTimer) {
          clearTimeout(transcriptDebounceTimer);
          transcriptDebounceTimer = null;
        }
        if (storageDebounceTimer) {
          clearTimeout(storageDebounceTimer);
          storageDebounceTimer = null;
        }
        if (storageWatcher) {
          try { storageWatcher.close(); } catch {}
          storageWatcher = null;
        }
        closeBrainWatchers();
      }
    }
  );

  syncBrainWatchers(true);
  tick(true);
  resetPollTimer();
  startCoordinatorHeartbeatAndWatch();
}

function deactivate() {}

module.exports = {
  activate,
  deactivate
};
