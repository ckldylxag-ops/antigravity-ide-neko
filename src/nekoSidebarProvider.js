'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { createNonce } = require('./formatters');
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

class NekoSidebarProvider {
  constructor(context, prefsStore, callbacks) {
    this.context = context;
    this.prefsStore = prefsStore;
    this.callbacks = callbacks || {};
    this.view = null;
    this.soundsB64 = this._loadBuiltinSounds();
  }

  _loadBuiltinSounds() {
    const out = {};
    const soundsDir = path.join(this.context.extensionPath, 'media', 'sounds');
    for (const name of SOUND_FILES) {
      const fp = path.join(soundsDir, `${name}.wav`);
      try {
        if (fs.existsSync(fp)) {
          out[name] = fs.readFileSync(fp).toString('base64');
        }
      } catch {}
    }
    return out;
  }

  _loadCustomAudioB64() {
    const p = this.prefsStore.get().customAudioPath;
    if (!p || !fs.existsSync(p)) return '';
    try {
      const stat = fs.statSync(p);
      if (stat.size > 4 * 1024 * 1024) return '';
      return fs.readFileSync(p).toString('base64');
    } catch {
      return '';
    }
  }

  _buildSkinUris(webview) {
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const purple = {};
    const heterochromia = {};
    for (const k of FRAME_KEYS) {
      purple[k] = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'frames', `${k}.webp`)).toString();
      heterochromia[k] = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'skins', 'heterochromia', `${k}.webp`)).toString();
    }
    return { purple, heterochromia };
  }

  _buildCustomFrameUris(webview) {
    const prefs = this.prefsStore.get();
    const out = {};
    for (const k of FRAME_KEYS) {
      const fp = prefs.customFrames?.[k];
      if (fp && fs.existsSync(fp)) {
        out[k] = webview.asWebviewUri(vscode.Uri.file(fp)).toString();
      } else {
        out[k] = '';
      }
    }
    return out;
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    const localRoots = [
      vscode.Uri.joinPath(this.context.extensionUri, 'media'),
      this.context.globalStorageUri
    ];
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: localRoots
    };
    webviewView.webview.html = this._renderHtml(webviewView.webview);

    webviewView.onDidDispose(() => {
      if (this.view === webviewView) this.view = null;
    });

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'ready': {
          this.postBoot();
          break;
        }
        case 'savePrefs': {
          const updated = this.prefsStore.save(msg.patch || {});
          if (this.callbacks.onPrefsChanged) this.callbacks.onPrefsChanged(updated);
          break;
        }
        case 'refresh': {
          if (this.callbacks.onRefresh) this.callbacks.onRefresh();
          break;
        }
        case 'openObserver': {
          if (this.callbacks.onOpenObserver) this.callbacks.onOpenObserver();
          break;
        }
        case 'openHeatmap': {
          if (this.callbacks.onOpenHeatmap) this.callbacks.onOpenHeatmap();
          break;
        }
        case 'toggleOverlay': {
          if (this.callbacks.onToggleOverlay) this.callbacks.onToggleOverlay();
          break;
        }
        case 'resetOverlayPos': {
          if (this.callbacks.onResetOverlayPos) this.callbacks.onResetOverlayPos();
          break;
        }
        case 'pickCustomFrame': {
          const frameKey = FRAME_KEYS.includes(msg.frameKey) ? msg.frameKey : 'idle';
          const picked = await vscode.window.showOpenDialog({
            canSelectMany: false,
            openLabel: '选择猫娘差分图片',
            filters: { '图片文件': ['png', 'webp', 'jpg', 'jpeg', 'gif'] }
          });
          if (picked && picked[0]) {
            const copied = this.prefsStore.importCustomAsset(picked[0].fsPath, `frame_${frameKey}`);
            if (copied) {
              const updated = this.prefsStore.save({ customFrames: { [frameKey]: copied } });
              if (this.callbacks.onPrefsChanged) this.callbacks.onPrefsChanged(updated);
              else this.postUpdate(this.callbacks.getSnapshot ? this.callbacks.getSnapshot() : null, updated);
            }
          }
          break;
        }
        case 'resetCustomFrames': {
          const updated = this.prefsStore.resetCustomFrames();
          if (this.callbacks.onPrefsChanged) this.callbacks.onPrefsChanged(updated);
          else this.postUpdate(this.callbacks.getSnapshot ? this.callbacks.getSnapshot() : null, updated);
          break;
        }
        case 'pickCustomAudio': {
          const picked = await vscode.window.showOpenDialog({
            canSelectMany: false,
            openLabel: '选择自定义戳一戳音频',
            filters: { '音频文件': ['wav', 'mp3', 'ogg', 'm4a'] }
          });
          if (picked && picked[0]) {
            const copied = this.prefsStore.importCustomAsset(picked[0].fsPath, 'custom_audio');
            if (copied) {
              const updated = this.prefsStore.save({ customAudioPath: copied, soundSet: 'custom', soundEnabled: true });
              this.postUpdate(this.callbacks.getSnapshot ? this.callbacks.getSnapshot() : null, updated, true);
              if (this.callbacks.onPrefsChanged) this.callbacks.onPrefsChanged(updated);
            }
          }
          break;
        }
        default:
          break;
      }
    });
  }

  postBoot() {
    if (!this.view) return;
    const webview = this.view.webview;
    const snapshot = this.callbacks.getSnapshot ? this.callbacks.getSnapshot() : null;
    webview.postMessage({
      type: 'boot',
      prefs: this.prefsStore.get(),
      snapshot,
      overlaySupported: this.callbacks.isOverlaySupported ? this.callbacks.isOverlaySupported() : false,
      overlayRunning: this.callbacks.getOverlayRunning ? this.callbacks.getOverlayRunning() : false,
      skinUris: this._buildSkinUris(webview),
      customFrameUris: this._buildCustomFrameUris(webview),
      soundsB64: this.soundsB64,
      customAudioB64: this._loadCustomAudioB64()
    });
  }

  postUpdate(snapshot, prefsOverride = null, reloadCustomAudio = false, overlayRunning = undefined) {
    if (!this.view) return;
    const webview = this.view.webview;
    const payload = {
      type: 'stateUpdate',
      snapshot,
      prefs: prefsOverride || this.prefsStore.get(),
      customFrameUris: this._buildCustomFrameUris(webview),
      overlayRunning: overlayRunning !== undefined
        ? Boolean(overlayRunning)
        : (this.callbacks.getOverlayRunning ? this.callbacks.getOverlayRunning() : false)
    };
    if (reloadCustomAudio) {
      payload.customAudioB64 = this._loadCustomAudioB64();
    }
    webview.postMessage(payload);
  }

  _renderHtml(webview) {
    const nonce = createNonce();
    const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'nekoSidebar.css'));
    const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'nekoSidebar.js'));

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; media-src ${webview.cspSource} data: blob:;" />
  <link rel="stylesheet" href="${cssUri}" />
  <title>Gemini 猫娘观察台</title>
</head>
<body>
  <div id="gn-root" class="gn-root" data-pose="idle">
    <div class="gn-topbar">
      <div class="gn-status-wrap">
        <span id="gn-state-tag" class="gn-state-tag is-idle">待机中</span>
        <span id="gn-model-badge" class="gn-model-badge">等待对话...</span>
      </div>
      <div class="gn-top-actions">
        <button id="gn-btn-observer-top" class="gn-icon-btn" title="上下文深度观察窗口">🔍</button>
        <button id="gn-btn-heatmap-top" class="gn-icon-btn" title="18 周每日 Token 热力图">📅</button>
        <button id="gn-btn-settings-top" class="gn-icon-btn" title="挂件设置">⚙️</button>
        <button id="gn-btn-refresh-top" class="gn-icon-btn" title="刷新数据">🔄</button>
      </div>
    </div>

    <div id="gn-stage-card" class="gn-stage-card">
      <div class="gn-thought-wrap">
        <svg class="gn-thought-svg" viewBox="0 0 226 146" fill="none" xmlns="http://www.w3.org/2000/svg">
          <ellipse cx="113" cy="54" rx="102" ry="48" fill="#ffffff" stroke="#a78bfa" stroke-width="2.4" />
          <ellipse cx="113" cy="116" rx="9" ry="6.5" fill="#ffffff" stroke="#a78bfa" stroke-width="2" />
          <ellipse cx="113" cy="133" rx="5.2" ry="4" fill="#ffffff" stroke="#a78bfa" stroke-width="1.8" />
        </svg>
        <div id="gn-thought-hit" class="gn-thought-hit"></div>
      </div>

      <div id="gn-avatar-wrap" class="gn-avatar-wrap">
        <button id="gn-avatar-btn" class="gn-avatar-btn" type="button" title="按住自由拖拽 · 左键摸头 · 右键设置">
          <div class="gn-avatar-flip">
            <div class="gn-avatar-anim">
              <img id="gn-frame-idle" class="gn-frame is-active" alt="idle" />
              <img id="gn-frame-eat" class="gn-frame" alt="eat" />
              <img id="gn-frame-grin" class="gn-frame" alt="grin" />
              <img id="gn-frame-xd" class="gn-frame" alt="xd" />
              <img id="gn-frame-wait" class="gn-frame" alt="wait" />
            </div>
          </div>
          <div id="gn-particles" class="gn-particles"></div>
        </button>
      </div>
    </div>

    <div class="gn-card">
      <div id="gn-overlay-bar" class="gn-actions-row">
        <button id="gn-btn-toggle-overlay" class="gn-btn gn-btn-primary">🪟 全屏透明浮窗：启动中</button>
        <button id="gn-btn-reset-overlay" class="gn-btn">📍 浮窗归位右下角</button>
      </div>
      <select id="gn-conv-select" class="gn-conv-select" title="切换要观察的对话"></select>

      <div id="gn-empty-tip" class="gn-empty-tip" style="display:none;">
        暂未扫描到 Antigravity 本地对话日志（<code>~/.gemini/antigravity/brain/</code>）。开始一次对话后会自动联动喵～
      </div>

      <div id="gn-metrics-wrap">
        <div>
          <div class="gn-bar-meta">
            <span>上下文窗口</span>
            <span id="gn-ctx-val">0%</span>
          </div>
          <div class="gn-bar-track">
            <div id="gn-ctx-fill" class="gn-bar-fill" style="width:0%;background:#10b981;"></div>
          </div>
        </div>

        <div class="gn-kv-grid" style="margin-top:8px;">
          <div class="gn-kv">
            <div class="gn-kv-k">本会话累计 Token</div>
            <div id="gn-kv-session" class="gn-kv-v">0</div>
            <div id="gn-kv-session-sub" class="gn-kv-sub">缓存命中 0%</div>
          </div>
          <div class="gn-kv">
            <div class="gn-kv-k">近 5h 本地用量</div>
            <div id="gn-kv-rolling" class="gn-kv-v">0</div>
            <div id="gn-kv-rolling-sub" class="gn-kv-sub">今日 0</div>
          </div>
          <div class="gn-kv">
            <div class="gn-kv-k">中位生成速率</div>
            <div id="gn-kv-speed" class="gn-kv-v">-- tok/s</div>
            <div id="gn-kv-speed-sub" class="gn-kv-sub">0 轮 · 0 步</div>
          </div>
          <div class="gn-kv">
            <div class="gn-kv-k">摸头计数</div>
            <div id="gn-kv-pats" class="gn-kv-v">0 次</div>
            <div id="gn-kv-pats-sub" class="gn-kv-sub">粉金异瞳皮肤</div>
          </div>
        </div>
      </div>

      <div class="gn-actions-row">
        <button id="gn-btn-open-observer" class="gn-btn gn-btn-primary">🔍 上下文观察窗</button>
        <button id="gn-btn-open-heatmap" class="gn-btn">📅 18周热力图</button>
      </div>
    </div>

    <div id="gn-settings" class="gn-settings">
      <div>
        <div class="gn-sec-title"><span>🎨 默认皮肤</span></div>
        <div class="gn-chip-row">
          <button class="gn-chip" data-skin="heterochromia">💗💛 粉金异瞳</button>
          <button class="gn-chip" data-skin="purple">💜 经典紫瞳</button>
        </div>
      </div>

      <div>
        <div class="gn-sec-title"><span>📏 挂件大小</span><span id="gn-set-size-val">136px</span></div>
        <div class="gn-slider-row">
          <input id="gn-set-size" type="range" min="72" max="220" step="4" value="136" />
        </div>
      </div>

      <div>
        <div class="gn-sec-title"><span>👁 不透明度</span><span id="gn-set-opacity-val">100%</span></div>
        <div class="gn-slider-row">
          <input id="gn-set-opacity" type="range" min="35" max="100" step="5" value="100" />
        </div>
      </div>

      <div>
        <div class="gn-sec-title"><span>💭 气泡缩放</span><span id="gn-set-bscale-val">100%</span></div>
        <div class="gn-chip-row">
          <button class="gn-chip" data-bscale-step="-0.1">－</button>
          <button class="gn-chip" data-bscale-step="reset">默认</button>
          <button class="gn-chip" data-bscale-step="0.1">＋</button>
        </div>
      </div>

      <div>
        <div class="gn-sec-title"><span>🔠 气泡字体</span><span id="gn-set-fscale-val">100%</span></div>
        <div class="gn-chip-row">
          <button class="gn-chip" data-fscale-step="-0.1">－</button>
          <button class="gn-chip" data-fscale-step="reset">默认</button>
          <button class="gn-chip" data-fscale-step="0.1">＋</button>
        </div>
      </div>

      <div>
        <div class="gn-sec-title"><span>⏱️ 互动气泡自动收起</span></div>
        <div class="gn-chip-row">
          <button class="gn-chip" data-autohide="0">关闭</button>
          <button class="gn-chip" data-autohide="5">5秒</button>
          <button class="gn-chip" data-autohide="8">8秒</button>
          <button class="gn-chip" data-autohide="15">15秒</button>
          <button class="gn-chip" data-autohide="30">30秒</button>
        </div>
      </div>

      <div>
        <div class="gn-sec-title"><span>🔊 戳一下音效</span><span id="gn-set-vol-val">78%</span></div>
        <div class="gn-chip-row" style="margin-bottom:6px;">
          <button class="gn-chip" data-soundset="nya">软萌喵呜</button>
          <button class="gn-chip" data-soundset="boing">Q弹叮咚</button>
          <button class="gn-chip" data-soundset="duck">小黄鸭</button>
          <button class="gn-chip" id="gn-btn-pick-audio">选本地音频</button>
        </div>
        <div class="gn-slider-row">
          <label class="gn-toggle"><input id="gn-chk-sound" type="checkbox" checked />启用</label>
          <input id="gn-set-vol" type="range" min="0" max="100" step="2" value="78" />
        </div>
      </div>

      <div>
        <div class="gn-sec-title"><span>🔔 联动与提醒</span></div>
        <div class="gn-toggle-grid">
          <label class="gn-toggle"><input id="gn-chk-turn-bubble" type="checkbox" checked />回合结束播报</label>
          <label class="gn-toggle"><input id="gn-chk-easter" type="checkbox" checked />完成呲牙笑</label>
          <label class="gn-toggle"><input id="gn-chk-review" type="checkbox" checked />待确认提醒</label>
          <label class="gn-toggle"><input id="gn-chk-review-sound" type="checkbox" checked />确认提示铃音</label>
        </div>
      </div>

      <div>
        <div class="gn-sec-title">
          <span>🖼️ 自定义形象</span>
          <button id="gn-btn-reset-frames" class="gn-chip">↺ 恢复默认</button>
        </div>
        <div class="gn-chip-row">
          <button class="gn-chip" data-pick-frame="idle">主形象</button>
          <button class="gn-chip" data-pick-frame="eat">思考</button>
          <button class="gn-chip" data-pick-frame="xd">戳一戳</button>
          <button class="gn-chip" data-pick-frame="grin">彩蛋</button>
          <button class="gn-chip" data-pick-frame="wait">确认</button>
        </div>
      </div>

      <div>
        <div class="gn-sec-title"><span>💬 自定义气泡台词</span></div>
        <form id="gn-dialogue-form" class="gn-dialogue-form">
          <input id="gn-dialogue-input" class="gn-dialogue-input" placeholder="输入猫娘台词，支持 {ctx_pct} 等变量" maxlength="120" />
          <button type="submit" class="gn-chip is-active">+ 添加</button>
        </form>
        <div class="gn-placeholder-tip">
          可用变量：<code>{ctx_pct}</code> <code>{ctx_used}</code> <code>{ctx_max}</code> <code>{tokens}</code> <code>{tokens_5h}</code> <code>{tokens_today}</code> <code>{cache_pct}</code> <code>{speed}</code> <code>{model}</code>
        </div>
        <div id="gn-dialogue-list" class="gn-dialogue-list"></div>
      </div>
    </div>
  </div>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }
}

module.exports = {
  NekoSidebarProvider
};
