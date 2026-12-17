'use strict';

const vscode = require('vscode');
const { formatTokens, formatDurationMs } = require('./formatters');

function shortModelName(label) {
  if (!label) return 'Gemini';
  return label
    .replace(/^Gemini\s+/i, 'G')
    .replace(/\s*\(XHigh\)/i, ' XH')
    .replace(/\s*\(High\)/i, ' H')
    .replace(/\s*\(Medium\)/i, ' M')
    .replace(/\s*\(Low\)/i, ' L')
    .trim();
}

class StatusBarController {
  constructor(priority = 100) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, priority);
    this.item.name = 'Antigravity 猫娘观察台';
    this.item.command = 'antigravityNeko.openObserver';
    this.visible = true;
  }

  setVisible(visible) {
    this.visible = Boolean(visible);
    if (this.visible) this.item.show();
    else this.item.hide();
  }

  update(snapshot) {
    if (!this.visible) {
      this.item.hide();
      return;
    }

    if (!snapshot || !snapshot.active) {
      this.item.text = '$(heart) 猫娘待机';
      this.item.backgroundColor = undefined;
      this.item.color = undefined;
      const tip = new vscode.MarkdownString(
        '**Gemini 猫娘观察台**\n\n暂未检测到活跃的 Antigravity 对话日志。\n\n点击打开观察窗口。'
      );
      tip.isTrusted = true;
      this.item.tooltip = tip;
      this.item.show();
      return;
    }

    const act = snapshot.active;
    const rol = snapshot.rolling || {};
    const wait = snapshot.activeWait;
    const modelShort = shortModelName(act.modelLabel);

    if (wait) {
      this.item.text = `$(bell-dot) 猫娘待确认 · 【${wait.projectName}】${wait.label}`;
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else if (snapshot.pose === 'eat') {
      const speedPart = act.speedTokPerSec ? ` · ${act.speedTokPerSec}t/s` : '';
      this.item.text = `$(sync~spin) 吃大米中 · ${modelShort} · Ctx ${act.contextPct}%${speedPart}`;
      this.item.backgroundColor = undefined;
    } else {
      const speedPart = act.speedTokPerSec ? ` · ${act.speedTokPerSec}t/s` : '';
      this.item.text = `$(hubot) ${modelShort} · Ctx ${act.contextPct}% · ${formatTokens(act.totalTokens)} · 缓存 ${act.cacheHitPct}%${speedPart}`;
      this.item.backgroundColor = undefined;
    }

    const lines = [
      `### 🐱 Gemini 猫娘观察台 (${act.modelLabel})`,
      '',
      `- **当前会话**：${act.title}`,
      `- **上下文占用**：\`${act.contextPct}%\`（${formatTokens(act.currentTokens)} / ${formatTokens(act.contextCeiling)}${act.compactCount > 0 ? `，已压缩 ${act.compactCount} 次` : ''}）`,
      `- **会话累计**：\`${formatTokens(act.totalTokens)}\`（输入 ${formatTokens(act.totalInputTokens)} · 缓存 ${formatTokens(act.totalCacheReadTokens)} · 输出 ${formatTokens(act.totalOutputTokens)}）`,
      `- **缓存命中率**：\`${act.cacheHitPct}%\` · **中位速率**：\`${act.speedTokPerSec || '--'} tok/s\` · **轮次/步数**：\`${act.promptCount} / ${act.stepCount}\``,
      `- **近 5h 本地用量**：\`${formatTokens(rol.tokens5h || 0)}\`${rol.reset5hMs > 0 ? `（最早记录 ${formatDurationMs(rol.reset5hMs)} 后滑出窗口）` : ''}`,
      `- **今日 / 近 7 天**：\`${formatTokens(rol.tokensToday || 0)}\` / \`${formatTokens(rol.tokens7d || 0)}\``
    ];

    if (wait) {
      lines.push('', `> ⚠️ **等待主人确认**：【${wait.projectName}】${wait.label}`);
    }

    lines.push(
      '',
      '[🪟 开关透明浮窗](command:antigravityNeko.toggleOverlay) · [🔍 上下文观察窗](command:antigravityNeko.openObserver) · [📅 18周热力图](command:antigravityNeko.openHeatmap) · [🐱 侧边栏](command:antigravityNeko.focusPet)'
    );

    const md = new vscode.MarkdownString(lines.join('\n'));
    md.isTrusted = true;
    md.supportThemeIcons = true;
    this.item.tooltip = md;
    this.item.show();
  }

  dispose() {
    this.item.dispose();
  }
}

module.exports = {
  StatusBarController
};
