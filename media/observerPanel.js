(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  const state = {
    tab: 'observer', // 'observer' | 'heatmap'
    snapshot: null,
    breakdown: null,
    selectedConvId: '',
    daily: null,
    selectedDate: '',
    tableDays: 14
  };

  function fmtTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(2)}K`;
    return String(Math.round(v));
  }

  function pctColor(pct) {
    const v = Number(pct) || 0;
    if (v >= 90) return '#ef4444';
    if (v >= 78) return '#f97316';
    if (v >= 62) return '#eab308';
    return '#10b981';
  }

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderTabs() {
    document.querySelectorAll('.obs-tab').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.tab === state.tab);
    });
    const obsView = document.getElementById('obs-view-observer');
    const hmView = document.getElementById('obs-view-heatmap');
    if (obsView) obsView.style.display = state.tab === 'observer' ? 'flex' : 'none';
    if (hmView) hmView.style.display = state.tab === 'heatmap' ? 'flex' : 'none';
  }

  function renderObserver() {
    const select = document.getElementById('obs-conv-select');
    const body = document.getElementById('obs-observer-body');
    const snap = state.snapshot;
    if (!body) return;

    if (select && snap) {
      const convs = snap.conversations || [];
      const activeId = state.selectedConvId || snap.activeConvId || '';
      if (!convs.length) {
        select.innerHTML = '<option value="">暂无本地 Antigravity 会话</option>';
      } else {
        select.innerHTML = convs.map((c) => {
          const star = c.matchesWorkspace ? '★ ' : '';
          const st = c.state === 'eat' ? '🍚 ' : (c.state === 'wait' ? '⚠️ ' : '');
          return `<option value="${escHtml(c.id)}" ${c.id === activeId ? 'selected' : ''}>${escHtml(`${star}${st}${c.title} · ${c.modelLabel} (${c.contextPct}%)`)}</option>`;
        }).join('');
      }
    }

    const b = state.breakdown;
    const conv = (snap?.conversations || []).find((c) => c.id === (b?.id || state.selectedConvId || snap?.activeConvId)) || snap?.active;
    const rol = snap?.rolling || {};

    if (!b || !conv) {
      body.innerHTML = '<div class="obs-empty">暂未找到可分析的对话记录（~/.gemini/antigravity/brain/&lt;id&gt;/.system_generated/logs/transcript.jsonl）。</div>';
      return;
    }

    const totalCatTokens = Math.max(1, (b.categories || []).reduce((acc, c) => acc + c.estTokens, 0) + b.userMessagesEstTokens + b.assistantTextEstTokens);
    const barColors = ['#8b5cf6', '#3b82f6', '#f59e0b', '#10b981', '#ec4899'];

    const catRows = [
      ...(b.categories || []).map((c, idx) => ({
        label: `${c.label} (${c.count} 次调用)`,
        tokens: c.estTokens,
        color: barColors[idx % barColors.length]
      })),
      {
        label: `用户与模型正文 (${b.activePromptsCount} 轮 / ${b.activePlannerStepsCount} 步)`,
        tokens: b.userMessagesEstTokens + b.assistantTextEstTokens,
        color: '#ec4899'
      }
    ].sort((a, bItem) => bItem.tokens - a.tokens);

    const activeSkillsHtml = (b.activeSkills || []).length
      ? b.activeSkills.map((s) => `<span class="obs-pill">${escHtml(s.name)} · ~${fmtTokens(s.estTokens)}</span>`).join('')
      : '<span class="obs-pill is-muted">当前活跃窗口无已读取的 SKILL.md</span>';

    const compactedSkillsHtml = (b.compactedSkills || []).length
      ? `<div style="margin-top:8px"><div class="obs-kpi-sub" style="margin-bottom:4px;">已被压缩的历史 Skill：</div><div class="obs-pill-row">${b.compactedSkills.map((s) => `<span class="obs-pill is-muted">${escHtml(s.name)}</span>`).join('')}</div></div>`
      : '';

    const heavyHtml = (b.heaviestSteps || []).length
      ? b.heaviestSteps.map((s) => `
          <div class="obs-list-item">
            <div class="obs-list-main">
              <div class="obs-list-title">#${s.stepIndex} ${escHtml(s.tool)}</div>
              <div class="obs-list-sub">${escHtml(s.target)}</div>
            </div>
            <div class="obs-list-num">~${fmtTokens(s.estTokens)}</div>
          </div>
        `).join('')
      : '<div class="obs-kpi-sub">本会话当前窗口暂无工具步骤。</div>';

    const filesHtml = (b.topFiles || []).length
      ? b.topFiles.map((f) => `
          <div class="obs-list-item">
            <div class="obs-list-main">
              <div class="obs-list-title" title="${escHtml(f.path)}">${escHtml(f.label)}</div>
              <div class="obs-list-sub">读 ${f.readCount} 次 · 写/改 ${f.editCount} 次</div>
            </div>
            <div class="obs-list-num">~${fmtTokens(f.estTokens)}</div>
          </div>
        `).join('')
      : '<div class="obs-kpi-sub">本会话当前窗口暂无高频读写文件。</div>';

    const basePct = b.currentTokens > 0 ? Math.min(100, Math.round((b.baseTokens / b.currentTokens) * 100)) : 0;
    const growthPct = Math.max(0, 100 - basePct);

    body.innerHTML = `
      <div class="obs-kpi-grid">
        <div class="obs-card">
          <div class="obs-kpi-label">当前上下文占用</div>
          <div class="obs-kpi-val" style="color:${pctColor(b.contextPct)}">${b.contextPct}%</div>
          <div class="obs-bar-track" style="margin-top:6px;">
            <div class="obs-bar-fill" style="width:${Math.min(100, b.contextPct)}%;background:${pctColor(b.contextPct)};"></div>
          </div>
          <div class="obs-kpi-sub">${fmtTokens(b.currentTokens)} / ${fmtTokens(b.contextCeiling)}${b.compactCount > 0 ? ` · 已压缩 ${b.compactCount} 次` : ''}</div>
        </div>

        <div class="obs-card">
          <div class="obs-kpi-label">会话累计 Token & 缓存命中</div>
          <div class="obs-kpi-val">${fmtTokens(conv.totalTokens)}</div>
          <div class="obs-kpi-sub">输入 ${fmtTokens(conv.totalInputTokens)} · 缓存 ${fmtTokens(conv.totalCacheReadTokens)} (${conv.cacheHitPct}%) · 输出 ${fmtTokens(conv.totalOutputTokens)}</div>
        </div>

        <div class="obs-card">
          <div class="obs-kpi-label">模型与生成速率</div>
          <div class="obs-kpi-val">${conv.speedTokPerSec ? `${conv.speedTokPerSec} tok/s` : '-- tok/s'}</div>
          <div class="obs-kpi-sub">${escHtml(conv.modelLabel)} · ${conv.promptCount} 轮 / ${conv.stepCount} 步</div>
        </div>

        <div class="obs-card">
          <div class="obs-kpi-label">本地滑动窗口用量（全部会话）</div>
          <div class="obs-kpi-val">${fmtTokens(rol.tokens5h || 0)} <span style="font-size:12px;font-weight:600;color:var(--obs-muted)">/ 5h</span></div>
          <div class="obs-kpi-sub">今日 ${fmtTokens(rol.tokensToday || 0)} (${rol.roundsToday || 0} 轮) · 近 7 天 ${fmtTokens(rol.tokens7d || 0)}</div>
        </div>
      </div>

      <div class="obs-two-col">
        <div class="obs-card">
          <div class="obs-sec-title"><span>🧱 上下文构成拆解</span><span class="obs-kpi-sub">基准 ${basePct}% · 增长 ${growthPct}%</span></div>
          <div class="obs-bar-row">
            <div class="obs-bar-meta"><span>系统提示词 / 初始基准 (Base)</span><span>${fmtTokens(b.baseTokens)} (首步缓存 ${fmtTokens(b.cachedSystemPrefixTokens)})</span></div>
            <div class="obs-bar-track"><div class="obs-bar-fill" style="width:${basePct}%;background:#6366f1;"></div></div>
          </div>
          <div class="obs-bar-row">
            <div class="obs-bar-meta"><span>当前活跃窗口净增长 (Active Growth)</span><span>${fmtTokens(b.activeGrowthTokens)}</span></div>
            <div class="obs-bar-track"><div class="obs-bar-fill" style="width:${growthPct}%;background:#10b981;"></div></div>
          </div>
          ${catRows.map((r) => {
            const p = Math.min(100, Math.round((r.tokens / totalCatTokens) * 100));
            return `
              <div class="obs-bar-row">
                <div class="obs-bar-meta"><span>${escHtml(r.label)}</span><span>~${fmtTokens(r.tokens)} (${p}%)</span></div>
                <div class="obs-bar-track"><div class="obs-bar-fill" style="width:${p}%;background:${r.color};"></div></div>
              </div>
            `;
          }).join('')}
        </div>

        <div class="obs-card">
          <div class="obs-sec-title"><span>📚 已加载 Skill 清单</span><span class="obs-kpi-sub">活跃 ${(b.activeSkills || []).length} 个</span></div>
          <div class="obs-pill-row">${activeSkillsHtml}</div>
          ${compactedSkillsHtml}

          <div class="obs-sec-title" style="margin-top:16px;"><span>📂 高频读写文件 Top 5</span></div>
          <div class="obs-list">${filesHtml}</div>
        </div>
      </div>

      <div class="obs-card">
        <div class="obs-sec-title"><span>🏋️ 当前活跃窗口最重工具步骤 Top 5</span><span class="obs-kpi-sub">共 ${b.activeToolCallsCount} 次工具调用</span></div>
        <div class="obs-list">${heavyHtml}</div>
      </div>
    `;
  }

  function renderHeatmap() {
    const body = document.getElementById('obs-heatmap-body');
    const daily = state.daily;
    if (!body) return;
    if (!daily || !daily.cells || !daily.cells.length) {
      body.innerHTML = '<div class="obs-empty">暂无每日 Token 统计记录。</div>';
      return;
    }

    const s = daily.summary;
    const cells = daily.cells;
    if (!state.selectedDate) state.selectedDate = cells[cells.length - 1].date;

    // Group into columns by week (Sunday=0 .. Saturday=6)
    const firstWeekday = cells[0].weekday;
    const padded = [];
    for (let i = 0; i < firstWeekday; i++) padded.push(null);
    for (const c of cells) padded.push(c);
    while (padded.length % 7 !== 0) padded.push(null);

    const weeks = [];
    for (let i = 0; i < padded.length; i += 7) {
      weeks.push(padded.slice(i, i + 7));
    }

    let lastMonth = '';
    const monthLabels = weeks.map((w) => {
      const firstReal = w.find(Boolean);
      if (!firstReal) return '';
      const m = firstReal.date.slice(0, 7);
      if (m !== lastMonth) {
        lastMonth = m;
        return `${parseInt(firstReal.date.slice(5, 7), 10)}月`;
      }
      return '';
    });

    const selectedCell = cells.find((c) => c.date === state.selectedDate) || cells[cells.length - 1];
    const detailModels = (selectedCell.models || []).slice(0, 4).map((m) => `${m.model}: ${fmtTokens(m.tokens)}`).join(' · ');

    const tableRows = cells.slice(-state.tableDays).reverse();

    body.innerHTML = `
      <div class="obs-kpi-grid">
        <div class="obs-card">
          <div class="obs-kpi-label">今日消耗</div>
          <div class="obs-kpi-val">${fmtTokens(s.todayTokens)}</div>
          <div class="obs-kpi-sub">连续活跃 ${s.streakDays} 天</div>
        </div>
        <div class="obs-card">
          <div class="obs-kpi-label">近 7 天 / 近 14 天</div>
          <div class="obs-kpi-val">${fmtTokens(s.last7dTokens)}</div>
          <div class="obs-kpi-sub">14 天累计 ${fmtTokens(s.last14dTokens)}</div>
        </div>
        <div class="obs-card">
          <div class="obs-kpi-label">近 30 天累计</div>
          <div class="obs-kpi-val">${fmtTokens(s.last30dTokens)}</div>
          <div class="obs-kpi-sub">18 周累计 ${fmtTokens(s.totalWindowTokens)}</div>
        </div>
        <div class="obs-card">
          <div class="obs-kpi-label">18 周活跃天数 & 峰值日</div>
          <div class="obs-kpi-val">${s.activeDays} 天</div>
          <div class="obs-kpi-sub">${s.bestDay ? `峰值 ${s.bestDay.date} (${fmtTokens(s.bestDay.totalTokens)})` : '暂无记录'}</div>
        </div>
      </div>

      <div class="obs-card">
        <div class="obs-sec-title"><span>📅 近 18 周每日 Token 贡献热力图</span><span class="obs-kpi-sub">点击任意格子查看单日明细</span></div>
        <div class="hm-wrap">
          <div class="hm-grid-shell">
            <div class="hm-weekdays">
              <span>日</span><span></span><span>二</span><span></span><span>四</span><span></span><span>六</span>
            </div>
            <div class="hm-cols-wrap">
              <div class="hm-months">
                ${monthLabels.map((lbl) => `<div class="hm-month-slot">${escHtml(lbl)}</div>`).join('')}
              </div>
              <div class="hm-cols">
                ${weeks.map((w) => `
                  <div class="hm-col">
                    ${w.map((c) => {
                      if (!c) return '<span class="hm-cell is-pad"></span>';
                      const sel = c.date === selectedCell.date ? ' is-selected' : '';
                      const tip = `${c.date}: ${fmtTokens(c.totalTokens)} (${c.rounds} 轮, 缓存 ${c.cacheHitPct}%)`;
                      return `<button class="hm-cell lv-${c.level}${sel}" data-hm-date="${c.date}" title="${escHtml(tip)}"></button>`;
                    }).join('')}
                  </div>
                `).join('')}
              </div>
            </div>
          </div>
        </div>

        <div class="hm-legend">
          <span>已选中：<strong>${selectedCell.date}</strong></span>
          <div class="hm-legend-scale">
            <span>少</span>
            <span class="hm-swatch" style="background:rgba(148,163,184,0.12)"></span>
            <span class="hm-swatch" style="background:rgba(139,92,246,0.28)"></span>
            <span class="hm-swatch" style="background:rgba(139,92,246,0.52)"></span>
            <span class="hm-swatch" style="background:rgba(139,92,246,0.78)"></span>
            <span class="hm-swatch" style="background:#a855f7"></span>
            <span>多</span>
          </div>
        </div>

        <div class="hm-day-detail">
          <strong>${selectedCell.date}</strong> · 总计 <strong>${fmtTokens(selectedCell.totalTokens)}</strong>
          （输入 ${fmtTokens(selectedCell.inputTokens)} · 缓存 ${fmtTokens(selectedCell.cacheReadTokens)} · 输出 ${fmtTokens(selectedCell.outputTokens)} · 缓存命中 ${selectedCell.cacheHitPct}% · ${selectedCell.rounds} 轮 / ${selectedCell.steps} 步）
          ${detailModels ? `<div class="obs-kpi-sub" style="margin-top:4px;">模型分布：${escHtml(detailModels)}</div>` : ''}
        </div>
      </div>

      <div class="obs-card">
        <div class="obs-sec-title">
          <span>📊 每日详细分解</span>
          <div class="obs-tabs">
            <button class="obs-btn ${state.tableDays === 7 ? 'is-active' : ''}" data-days="7">近 7 天</button>
            <button class="obs-btn ${state.tableDays === 14 ? 'is-active' : ''}" data-days="14">近 14 天</button>
            <button class="obs-btn ${state.tableDays === 30 ? 'is-active' : ''}" data-days="30">近 30 天</button>
          </div>
        </div>
        <div class="obs-table-wrap">
          <table class="obs-table">
            <thead>
              <tr>
                <th>日期</th>
                <th>总计 Token</th>
                <th>输入</th>
                <th>缓存读取</th>
                <th>输出</th>
                <th>缓存命中</th>
                <th>轮次 / 步数</th>
                <th>主力模型</th>
              </tr>
            </thead>
            <tbody>
              ${tableRows.map((r) => `
                <tr>
                  <td>${r.date}</td>
                  <td><strong>${fmtTokens(r.totalTokens)}</strong></td>
                  <td>${fmtTokens(r.inputTokens)}</td>
                  <td>${fmtTokens(r.cacheReadTokens)}</td>
                  <td>${fmtTokens(r.outputTokens)}</td>
                  <td>${r.cacheHitPct}%</td>
                  <td>${r.rounds} / ${r.steps}</td>
                  <td>${escHtml(r.topModel || '--')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderAll() {
    renderTabs();
    renderObserver();
    renderHeatmap();
  }

  document.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('.obs-tab');
    if (tabBtn && tabBtn.dataset.tab) {
      state.tab = tabBtn.dataset.tab;
      renderTabs();
      return;
    }
    const hmCell = e.target.closest('[data-hm-date]');
    if (hmCell) {
      state.selectedDate = hmCell.dataset.hmDate;
      renderHeatmap();
      return;
    }
    const daysBtn = e.target.closest('[data-days]');
    if (daysBtn) {
      state.tableDays = Number(daysBtn.dataset.days) || 14;
      renderHeatmap();
      return;
    }
    if (e.target.closest('#obs-btn-refresh')) {
      vscode.postMessage({ type: 'refresh', convId: state.selectedConvId });
    }
  });

  const select = document.getElementById('obs-conv-select');
  if (select) {
    select.addEventListener('change', () => {
      state.selectedConvId = select.value || '';
      vscode.postMessage({ type: 'selectConversation', convId: state.selectedConvId });
    });
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'data') {
      if (msg.initialTab) state.tab = msg.initialTab;
      if (msg.snapshot) state.snapshot = msg.snapshot;
      if (msg.selectedConvId !== undefined) state.selectedConvId = msg.selectedConvId;
      if (msg.breakdown !== undefined) state.breakdown = msg.breakdown;
      if (msg.daily) state.daily = msg.daily;
      renderAll();
    } else if (msg.type === 'switchTab' && msg.tab) {
      state.tab = msg.tab;
      renderTabs();
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
