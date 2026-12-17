'use strict';

const vscode = require('vscode');
const { createNonce } = require('./formatters');

class ObserverPanelProvider {
  constructor(context, engine, prefsStore) {
    this.context = context;
    this.engine = engine;
    this.prefsStore = prefsStore;
    this.panel = null;
    this.selectedConvId = '';
    this.pendingTab = 'observer';
  }

  open(tab = 'observer', convId = '') {
    this.pendingTab = tab === 'heatmap' ? 'heatmap' : 'observer';
    if (convId) this.selectedConvId = convId;

    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
      this.panel.webview.postMessage({ type: 'switchTab', tab: this.pendingTab });
      this.pushData(true);
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'antigravityNeko.observerPanel',
      '反重力观察窗 · 上下文与每日 Token 统计',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
      }
    );

    this.panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'logo.png');
    this.panel.webview.html = this._renderHtml(this.panel.webview);

    this.panel.onDidDispose(() => {
      this.panel = null;
    });

    this.panel.webview.onDidReceiveMessage((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        this.pushData(true);
      } else if (msg.type === 'selectConversation') {
        this.selectedConvId = String(msg.convId || '').trim().toLowerCase();
        this.pushData(false);
      } else if (msg.type === 'refresh') {
        if (msg.convId) this.selectedConvId = String(msg.convId).trim().toLowerCase();
        this.engine.refresh(true);
        this.pushData(false);
      }
    });
  }

  pushData(includeInitialTab = false) {
    if (!this.panel) return;
    const preferred = this.selectedConvId || this.prefsStore.get().selectedConvId || '';
    const snapshot = this.engine.getSnapshot(preferred);
    const targetConvId = this.selectedConvId || snapshot.activeConvId || '';
    const breakdown = targetConvId ? this.engine.getConversationBreakdown(targetConvId) : null;
    const daily = this.engine.getDailyTokenStats(126);

    const payload = {
      type: 'data',
      snapshot,
      selectedConvId: targetConvId,
      breakdown,
      daily
    };
    if (includeInitialTab) payload.initialTab = this.pendingTab;
    this.panel.webview.postMessage(payload);
  }

  dispose() {
    if (this.panel) {
      this.panel.dispose();
      this.panel = null;
    }
  }
}

ObserverPanelProvider.prototype._renderHtml = function (webview) {
  const nonce = createNonce();
  const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'observerPanel.css'));
  const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'observerPanel.js'));
  const logoUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'logo.png'));

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <link rel="stylesheet" href="${cssUri}" />
  <title>反重力观察窗</title>
</head>
<body>
  <div class="obs-shell">
    <div class="obs-header">
      <div class="obs-title-group">
        <img class="obs-logo" src="${logoUri}" alt="logo" />
        <div>
          <h1 class="obs-title">Gemini 猫娘观察台 · 反重力观察窗</h1>
          <div class="obs-sub">纯只读解析本地 Antigravity transcript.jsonl · 无侵入式 IDE 原生面板</div>
        </div>
      </div>
      <div class="obs-tabs">
        <button class="obs-tab is-active" data-tab="observer">🔍 上下文观察</button>
        <button class="obs-tab" data-tab="heatmap">📅 18周每日热力图</button>
        <button id="obs-btn-refresh" class="obs-btn">🔄 刷新</button>
      </div>
    </div>

    <div id="obs-view-observer" style="display:flex;flex-direction:column;gap:14px;">
      <div class="obs-toolbar">
        <select id="obs-conv-select" class="obs-select"></select>
      </div>
      <div id="obs-observer-body" style="display:flex;flex-direction:column;gap:12px;"></div>
    </div>

    <div id="obs-view-heatmap" style="display:none;flex-direction:column;gap:14px;">
      <div id="obs-heatmap-body" style="display:flex;flex-direction:column;gap:12px;"></div>
    </div>
  </div>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
};

module.exports = {
  ObserverPanelProvider
};
