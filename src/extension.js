'use strict';

const vscode = require('vscode');
const { TranscriptEngine } = require('./transcriptEngine');
const { PrefsStore } = require('./prefsStore');
const { StatusBarController } = require('./statusBarController');
const { NekoSidebarProvider } = require('./nekoSidebarProvider');
const { ObserverPanelProvider } = require('./observerPanelProvider');
const { OverlayController } = require('./overlayController');

function readConfig() {
  const cfg = vscode.workspace.getConfiguration('antigravityNeko');
  return {
    appDataDir: cfg.get('appDataDir', ''),
    pollIntervalMs: Math.max(800, Math.min(15000, Number(cfg.get('pollIntervalMs', 2000)) || 2000)),
    showStatusBar: Boolean(cfg.get('showStatusBar', true)),
    statusBarPriority: Number(cfg.get('statusBarPriority', 100)) || 100,
    showWaitNotification: Boolean(cfg.get('showWaitNotification', true)),
    defaultContextWindow: Math.max(0, Number(cfg.get('defaultContextWindow', 0)) || 0),
    matchWorkspaceFirst: Boolean(cfg.get('matchWorkspaceFirst', true)),
    enableFloatingOverlay: Boolean(cfg.get('enableFloatingOverlay', true))
  };
}

function getWorkspacePaths() {
  const folders = vscode.workspace.workspaceFolders || [];
  return folders.map((f) => f.uri.fsPath).filter(Boolean);
}

function activate(context) {
  const cfg = readConfig();
  const prefsStore = new PrefsStore(context.globalStorageUri.fsPath);
  const engine = new TranscriptEngine({
    appDataDir: cfg.appDataDir,
    defaultContextWindow: cfg.defaultContextWindow,
    matchWorkspaceFirst: cfg.matchWorkspaceFirst,
    workspaceFolders: getWorkspacePaths()
  });

  const statusBar = new StatusBarController(cfg.statusBarPriority);
  statusBar.setVisible(cfg.showStatusBar);

  const observerPanel = new ObserverPanelProvider(context, engine, prefsStore);

  const notifiedWaitKeys = new Set();
  let lastSnapshot = null;
  let pollTimer = null;
  let isFirstTick = true;

  function getLatestSnapshot(forceRefresh = false) {
    if (forceRefresh) engine.refresh(true);
    const preferredConvId = prefsStore.get().selectedConvId || '';
    lastSnapshot = engine.getSnapshot(preferredConvId);
    return lastSnapshot;
  }

  let sidebarProvider = null;
  let overlay = null;

  function broadcastAll(snap, prefsOverride = null, opts = {}) {
    const s = snap || lastSnapshot || getLatestSnapshot(false);
    const p = prefsOverride || prefsStore.get();
    statusBar.update(s);
    if (sidebarProvider) sidebarProvider.postUpdate(s, p, false, overlay ? overlay.isRunning() : false);
    if (overlay && !opts.skipOverlaySync) overlay.sync(s);
    if (observerPanel.panel) observerPanel.pushData(false);
  }

  overlay = new OverlayController(context.extensionPath, prefsStore, {
    onStatusChanged: (running) => {
      if (sidebarProvider) sidebarProvider.postUpdate(lastSnapshot, prefsStore.get(), false, running);
    },
    onPrefsChanged: (updated, opts = {}) => {
      broadcastAll(lastSnapshot, updated, opts);
    },
    onCommand: (cmd) => {
      if (cmd === 'openObserver') {
        observerPanel.open('observer', lastSnapshot?.activeConvId || '');
      } else if (cmd === 'openHeatmap') {
        observerPanel.open('heatmap', lastSnapshot?.activeConvId || '');
      } else if (cmd === 'focusPet') {
        vscode.commands.executeCommand('antigravityNeko.focusPet');
      } else if (cmd === 'toggleSound') {
        vscode.commands.executeCommand('antigravityNeko.toggleSound');
      } else if (cmd === 'switchSkin') {
        vscode.commands.executeCommand('antigravityNeko.switchSkin');
      } else if (cmd === 'hideOverlay') {
        overlay.stop();
        const updated = prefsStore.save({ overlayEnabled: false });
        if (sidebarProvider) sidebarProvider.postUpdate(lastSnapshot, updated, false, false);
        vscode.window.setStatusBarMessage('🙈 已隐藏全屏透明猫娘浮窗（可在状态栏或侧边栏随时重新开启）', 3500);
      }
    }
  });

  sidebarProvider = new NekoSidebarProvider(context, prefsStore, {
    getSnapshot: () => lastSnapshot || getLatestSnapshot(false),
    getOverlayRunning: () => overlay.isRunning(),
    isOverlaySupported: () => overlay.isSupported(),
    onRefresh: () => tick(true),
    onPrefsChanged: (updated) => {
      const snap = getLatestSnapshot(false);
      statusBar.update(snap);
      overlay.sync(snap);
      if (observerPanel.panel) observerPanel.pushData(false);
      if (sidebarProvider) sidebarProvider.postUpdate(snap, updated, false, overlay.isRunning());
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
    overlay
  );

  function maybeNotifyWait(snap) {
    const currentCfg = readConfig();
    const prefs = prefsStore.get();
    if (!currentCfg.showWaitNotification || !prefs.reviewAlertEnabled) return;
    const wait = snap?.activeWait;
    if (!wait || !wait.key) return;
    if (notifiedWaitKeys.has(wait.key)) return;
    notifiedWaitKeys.add(wait.key);
    if (isFirstTick) return;

    vscode.window
      .showWarningMessage(
        `🐱 【${wait.projectName}】请求主人确认啦！(${wait.label})`,
        '查看猫娘面板',
        '打开观察窗口'
      )
      .then((choice) => {
        if (choice === '查看猫娘面板') {
          vscode.commands.executeCommand('antigravityNeko.focusPet');
        } else if (choice === '打开观察窗口') {
          observerPanel.open('observer', wait.convId);
        }
      });
  }

  function tick(forceRefresh = false) {
    try {
      const snap = getLatestSnapshot(forceRefresh);
      statusBar.update(snap);
      sidebarProvider.postUpdate(snap, prefsStore.get(), false, overlay.isRunning());
      overlay.sync(snap);
      if (observerPanel.panel) {
        observerPanel.pushData(false);
      }
      maybeNotifyWait(snap);
      isFirstTick = false;
    } catch (err) {
      console.error('[antigravity-ide-neko] poll error:', err);
    }
  }

  function resetPollTimer() {
    if (pollTimer) clearInterval(pollTimer);
    const interval = readConfig().pollIntervalMs;
    pollTimer = setInterval(() => tick(false), interval);
  }

  context.subscriptions.push(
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
      if (overlay.isRunning()) {
        overlay.stop();
        const updated = prefsStore.save({ overlayEnabled: false });
        sidebarProvider.postUpdate(lastSnapshot, updated, false, false);
        vscode.window.setStatusBarMessage('🙈 全屏透明猫娘浮窗已隐藏', 2500);
      } else {
        const updated = prefsStore.save({ overlayEnabled: true });
        overlay.start(lastSnapshot || getLatestSnapshot(false));
        sidebarProvider.postUpdate(lastSnapshot, updated, false, overlay.isRunning());
        vscode.window.setStatusBarMessage('🐱 全屏透明猫娘浮窗已启动（可全屏幕任意拖拽）', 3000);
      }
    }),
    vscode.commands.registerCommand('antigravityNeko.resetOverlayPos', () => {
      overlay.resetPosition();
      vscode.window.setStatusBarMessage('📍 猫娘浮窗已归位到屏幕右下角', 2000);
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
      if (nextCfg.enableFloatingOverlay && prefsStore.get().overlayEnabled && !overlay.isRunning()) {
        overlay.start(lastSnapshot || getLatestSnapshot(false));
      } else if (!nextCfg.enableFloatingOverlay && overlay.isRunning()) {
        overlay.stop();
      }
      resetPollTimer();
      tick(true);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      engine.updateOptions({ workspaceFolders: getWorkspacePaths() });
      tick(true);
    }),
    {
      dispose: () => {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }
    }
  );

  tick(true);
  resetPollTimer();

  // Default: launch native Windows transparent floating catgirl overlay on startup
  if (cfg.enableFloatingOverlay && prefsStore.get().overlayEnabled && overlay.isSupported()) {
    overlay.start(lastSnapshot);
  }
}

function deactivate() {}

module.exports = {
  activate,
  deactivate
};
