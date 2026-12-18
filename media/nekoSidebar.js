(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  const BUILTIN_DIALOGUES = [
    '好猫猫... ♥',
    '好模型... ↓',
    'token 自由喵～',
    '今天也要一起写厉害的代码喵！',
    '上下文才占 {ctx_pct}%，本喵还很有精神喵！',
    '本对话已用 {tokens} token 啦，缓存命中 {cache_pct}% 喵～',
    '最近 5 小时消耗了 {tokens_5h}，今日已用 {tokens_today} 喵！',
    '吃饱大米就继续干活喵！',
    '当前是 {model}，速度 {speed} tok/s 喵～',
    '主人已经摸了本喵 {pat_count} 次头啦 ♥',
    '别戳太用力啦……会变笨的喵 ><'
  ];

  const POSE_LABELS = {
    idle: '待机中',
    eat: '吃大米思考中',
    wait: '等待确认！',
    xd: '戳一下 ><',
    grin: '完成啦！'
  };

  const FRAME_NAMES = [
    { key: 'idle', label: '主形象' },
    { key: 'eat', label: '思考差分' },
    { key: 'xd', label: '戳一戳' },
    { key: 'grin', label: '彩蛋/完成' },
    { key: 'wait', label: '确认提醒' }
  ];

  const state = {
    prefs: null,
    snapshot: null,
    skinUris: { purple: {}, heterochromia: {} },
    customFrameUris: {},
    soundsB64: {},
    customAudioB64: '',
    bubbleStage: 0, // 0=closed, 1=stats, 2=dialogue, 3=turn-end, 4=review-alert
    currentDialogue: '',
    lastDialogueText: '',
    settingsOpen: false,
    pokeUntil: 0,
    pokeTimer: null,
    celebrateUntil: 0,
    celebrateTimer: null,
    pokeCombo: 0,
    lastPokeAt: 0,
    pokeDir: 1,
    pokeAnim: null,
    bubbleTimer: null,
    bubbleHovered: false,
    bubbleFadeTimer: null,
    lastTurnKey: '',
    lastAlertKey: '',
    activeTurnSummary: null,
    activeReview: null,
    overlaySupported: true,
    overlayRunning: false,
    sidebarDragPos: null
  };

  // ---- Web Audio Engine (Offline WAV + Pre-decode + 60s Idle Suspend + Osc Fallback) ----
  const AUDIO_IDLE_MS = 60000;
  let audioCtx = null;
  let audioSuspendTimer = null;
  const decodedAudio = Object.create(null);
  const decodingAudio = Object.create(null);

  function suspendAudioNow() {
    if (audioSuspendTimer) {
      clearTimeout(audioSuspendTimer);
      audioSuspendTimer = null;
    }
    if (audioCtx && audioCtx.state === 'running') {
      try { audioCtx.suspend(); } catch {}
    }
  }

  function armAudioIdle() {
    if (audioSuspendTimer) clearTimeout(audioSuspendTimer);
    audioSuspendTimer = setTimeout(() => {
      audioSuspendTimer = null;
      suspendAudioNow();
    }, AUDIO_IDLE_MS);
  }

  function getAudioCtx(createIfNeeded) {
    if (!state.prefs || !state.prefs.soundEnabled) return null;
    if (!audioCtx && createIfNeeded) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        audioCtx = new AC({ latencyHint: 'interactive' });
      } catch {
        return null;
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      try { audioCtx.resume(); } catch {}
    }
    if (audioCtx) armAudioIdle();
    return audioCtx;
  }

  function base64ToArrayBuffer(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function decodeSoundKey(key, b64) {
    if (!key || !b64) return Promise.resolve(null);
    if (decodedAudio[key]) return Promise.resolve(decodedAudio[key]);
    if (decodingAudio[key]) return decodingAudio[key];
    const ctx = getAudioCtx(true);
    if (!ctx) return Promise.resolve(null);
    try {
      const raw = base64ToArrayBuffer(b64);
      decodingAudio[key] = new Promise((resolve) => {
        ctx.decodeAudioData(
          raw,
          (buf) => {
            decodedAudio[key] = buf;
            delete decodingAudio[key];
            resolve(buf);
          },
          () => {
            delete decodingAudio[key];
            resolve(null);
          }
        );
      });
      return decodingAudio[key];
    } catch {
      return Promise.resolve(null);
    }
  }

  function playOscFallback(kind) {
    const ctx = getAudioCtx(true);
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const vol = Math.max(0, Math.min(1, Number(state.prefs?.volume) || 0.78)) * 0.22;
      if (vol <= 0.001) return;
      if (kind === 'alert') {
        [880, 1108.73, 1318.51].forEach((freq, idx) => {
          const t0 = now + idx * 0.095;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, t0);
          gain.gain.setValueAtTime(0.001, t0);
          gain.gain.linearRampToValueAtTime(vol, t0 + 0.012);
          gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.14);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(t0);
          osc.stop(t0 + 0.15);
        });
        return;
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      if (kind === 'press') {
        osc.frequency.setValueAtTime(340, now);
        osc.frequency.exponentialRampToValueAtTime(240, now + 0.055);
      } else {
        osc.frequency.setValueAtTime(520, now);
        osc.frequency.exponentialRampToValueAtTime(860, now + 0.09);
      }
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(vol, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.15);
    } catch {}
  }

  function playSound(soundKey, fallbackKind) {
    if (!state.prefs || !state.prefs.soundEnabled) return;
    const vol = Math.max(0, Math.min(1, Number(state.prefs.volume) || 0.78));
    if (vol <= 0.001) return;

    const b64 = soundKey === 'custom' ? state.customAudioB64 : state.soundsB64[soundKey];
    if (!b64) {
      playOscFallback(fallbackKind || 'release');
      return;
    }
    decodeSoundKey(soundKey, b64).then((buf) => {
      const ctx = getAudioCtx(true);
      if (!ctx || !buf) {
        playOscFallback(fallbackKind || 'release');
        return;
      }
      try {
        const src = ctx.createBufferSource();
        const gain = ctx.createGain();
        src.buffer = buf;
        gain.gain.value = vol;
        src.connect(gain);
        gain.connect(ctx.destination);
        src.start(0);
      } catch {
        playOscFallback(fallbackKind || 'release');
      }
    });
  }

  function playPokeSound(phase) {
    const set = state.prefs?.soundSet || 'boing';
    if (set === 'custom' && state.customAudioB64) {
      if (phase === 'release') playSound('custom', 'release');
      return;
    }
    const activeSet = ['boing', 'nya', 'duck'].includes(set) ? set : 'boing';
    playSound(`${activeSet}_${phase}`, phase);
  }

  // ---- Helpers ----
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

  function renderDialogueTemplate(tpl) {
    const act = state.snapshot?.active;
    const rol = state.snapshot?.rolling || {};
    const vars = {
      ctx_pct: act ? String(act.contextPct) : '0',
      ctx_used: act ? fmtTokens(act.currentTokens) : '0',
      ctx_max: act ? fmtTokens(act.contextCeiling) : '1M',
      tokens: act ? fmtTokens(act.totalTokens) : '0',
      tokens_5h: fmtTokens(rol.tokens5h || 0),
      tokens_7d: fmtTokens(rol.tokens7d || 0),
      tokens_today: fmtTokens(rol.tokensToday || 0),
      cache_pct: act ? String(act.cacheHitPct) : '0',
      speed: act && act.speedTokPerSec ? String(act.speedTokPerSec) : '--',
      model: act ? act.modelLabel : 'Gemini',
      pat_count: String(state.prefs?.patCount || 0)
    };
    return String(tpl || '').replace(/\{([a-z0-9_]+)\}/gi, (_, k) => (vars[k] !== undefined ? vars[k] : `{${k}}`));
  }

  function pickNextDialogue() {
    const pool = [...BUILTIN_DIALOGUES, ...(state.prefs?.customDialogues || [])].filter(Boolean);
    if (!pool.length) return '喵～';
    let candidate = pool[Math.floor(Math.random() * pool.length)];
    if (pool.length > 1 && candidate === state.lastDialogueText) {
      candidate = pool[(pool.indexOf(candidate) + 1) % pool.length];
    }
    state.lastDialogueText = candidate;
    return renderDialogueTemplate(candidate);
  }

  function computeEffectivePose() {
    const now = Date.now();
    if (state.pokeUntil > now) return 'xd';
    if (state.celebrateUntil > now) return 'grin';
    return state.snapshot?.pose || 'idle';
  }

  // ---- Particles ----
  function spawnParticles(count = 4, isCombo = false) {
    const host = document.getElementById('gn-particles');
    if (!host) return;
    const glyphs = isCombo ? ['★', '♥', '✦', '♪'] : ['♥', '✦', '♪'];
    const colors = isCombo ? ['#f59e0b', '#ec4899', '#a78bfa', '#38bdf8'] : ['#ec4899', '#a78bfa', '#60a5fa'];
    for (let i = 0; i < count; i++) {
      const el = document.createElement('span');
      el.className = 'gn-particle';
      el.textContent = glyphs[i % glyphs.length];
      el.style.color = colors[i % colors.length];
      el.style.left = `${34 + Math.random() * 32}%`;
      el.style.top = `${18 + Math.random() * 24}%`;
      el.style.setProperty('--dx', `${Math.round((Math.random() - 0.5) * 44)}px`);
      host.appendChild(el);
      setTimeout(() => el.remove(), 900);
    }
  }

  // ---- Bubble Auto-Hide ----
  function clearBubbleTimer() {
    if (state.bubbleTimer) {
      clearTimeout(state.bubbleTimer);
      state.bubbleTimer = null;
    }
  }

  function scheduleBubbleAutoHide(overrideMs) {
    clearBubbleTimer();
    if (state.bubbleStage === 0) return;
    let ms = overrideMs;
    if (ms === undefined) {
      if (state.bubbleStage === 4) ms = 4000;
      else if (state.bubbleStage === 3) ms = 10000;
      else {
        const sec = Number(state.prefs?.bubbleAutoHideSec ?? 8);
        ms = sec > 0 ? sec * 1000 : 0;
      }
    }
    if (!ms || ms <= 0) return;
    state.bubbleTimer = setTimeout(() => {
      state.bubbleTimer = null;
      if (state.bubbleHovered && (state.bubbleStage === 1 || state.bubbleStage === 2)) {
        scheduleBubbleAutoHide(2000);
        return;
      }
      state.bubbleStage = 0;
      renderBubble();
    }, ms);
  }

  // ---- Rendering ----
  function applyVisualVars() {
    const p = state.prefs;
    if (!p) return;
    document.documentElement.style.setProperty('--gn-size', `${p.size}px`);
    document.documentElement.style.setProperty('--gn-bubble-scale', String(p.bubbleScale));
    document.documentElement.style.setProperty('--gn-bubble-font-scale', String(p.bubbleFontScale));
    const avatarWrap = document.getElementById('gn-avatar-wrap');
    if (avatarWrap) avatarWrap.style.opacity = String(p.opacity);
  }

  function renderFrames() {
    const p = state.prefs;
    if (!p) return;
    const pose = computeEffectivePose();
    const root = document.getElementById('gn-root');
    if (root) root.setAttribute('data-pose', pose);

    const skinMap = state.skinUris[p.skin] || state.skinUris.purple || {};
    for (const f of FRAME_NAMES) {
      const img = document.getElementById(`gn-frame-${f.key}`);
      if (!img) continue;
      const customUri = state.customFrameUris[f.key];
      const targetSrc = customUri || skinMap[f.key] || '';
      if (targetSrc && img.dataset.src !== targetSrc) {
        img.src = targetSrc;
        img.dataset.src = targetSrc;
      }
      img.classList.toggle('is-active', pose === f.key);
    }

    const tag = document.getElementById('gn-state-tag');
    if (tag) {
      tag.textContent = POSE_LABELS[pose] || '待机中';
      tag.className = `gn-state-tag is-${pose}`;
    }
  }

  function renderBubble() {
    const stageCard = document.getElementById('gn-stage-card');
    const hit = document.getElementById('gn-thought-hit');
    if (!stageCard || !hit) return;

    const open = state.bubbleStage > 0;
    stageCard.classList.toggle('is-bubble-open', open);
    stageCard.classList.toggle('is-review-alert', state.bubbleStage === 4);

    if (!open) return;

    const act = state.snapshot?.active;
    const rol = state.snapshot?.rolling || {};

    if (state.bubbleStage === 4 && state.activeReview) {
      const r = state.activeReview;
      hit.innerHTML = `
        <div class="gn-th-label">⚠️ 需要主人处理</div>
        <div class="gn-th-proj">【${escHtml(r.projectName)}】请求确认啦！</div>
        <div class="gn-th-sub">${escHtml(r.label)}</div>
      `;
      return;
    }

    if (state.bubbleStage === 3 && state.activeTurnSummary) {
      const t = state.activeTurnSummary;
      hit.innerHTML = `
        <div class="gn-th-label">✨ 本轮对话完成</div>
        <div class="gn-th-hero">+${fmtTokens(t.deltaTokens)}</div>
        <div class="gn-th-sub">上下文 ${act ? act.contextPct : 0}% · 缓存 ${t.cacheHitPct}% · ${t.durationSec}s</div>
        <div class="gn-th-hint">点击关闭 · 10秒自动收起</div>
      `;
      return;
    }

    if (state.bubbleStage === 2) {
      hit.innerHTML = `
        <div class="gn-th-line">${escHtml(state.currentDialogue || pickNextDialogue())}</div>
        <div class="gn-th-hint">再点一次收起气泡</div>
      `;
      return;
    }

    // Stage 1: Context & Local Usage bars
    const ctxPct = act ? act.contextPct : 0;
    const ctxUsed = act ? fmtTokens(act.currentTokens) : '0';
    const ctxMax = act ? fmtTokens(act.contextCeiling) : '1M';
    const cachePct = act ? act.cacheHitPct : 0;
    hit.innerHTML = `
      <div class="gn-th-bars">
        <div class="gn-th-bar-row">
          <div class="gn-th-bar-meta">
            <span>上下文</span>
            <span>${ctxPct}% (${ctxUsed}/${ctxMax})</span>
          </div>
          <div class="gn-th-bar-track">
            <div class="gn-th-bar-fill" style="width:${Math.min(100, ctxPct)}%;background:${pctColor(ctxPct)}"></div>
          </div>
        </div>
        <div class="gn-th-bar-row">
          <div class="gn-th-bar-meta">
            <span>缓存命中</span>
            <span>${cachePct}% · ${act ? fmtTokens(act.totalTokens) : '0'}</span>
          </div>
          <div class="gn-th-bar-track">
            <div class="gn-th-bar-fill" style="width:${Math.min(100, cachePct)}%;background:#8b5cf6"></div>
          </div>
        </div>
      </div>
      <div class="gn-th-sub" style="margin-top:4px">5h ${fmtTokens(rol.tokens5h || 0)} · 今日 ${fmtTokens(rol.tokensToday || 0)}</div>
      <div class="gn-th-hint">再摸头看台词 →</div>
    `;
  }

  function renderOverlayBar() {
    const bar = document.getElementById('gn-overlay-bar');
    const btn = document.getElementById('gn-btn-toggle-overlay');
    if (bar) bar.style.display = state.overlaySupported === false ? 'none' : 'grid';
    if (btn) {
      btn.textContent = state.overlayRunning ? '🪟 透明浮窗：已开启' : '🪟 开启全屏透明浮窗';
      btn.classList.toggle('gn-btn-primary', Boolean(state.overlayRunning));
    }
  }

  function renderTelemetry() {
    const snap = state.snapshot;
    const act = snap?.active;
    const rol = snap?.rolling || {};

    const modelBadge = document.getElementById('gn-model-badge');
    if (modelBadge) {
      modelBadge.textContent = act ? act.modelLabel : '等待对话日志...';
      modelBadge.title = act ? `${act.modelLabel} · ${act.title}` : '未检测到本地 transcript.jsonl';
    }

    // Conversation switcher
    const select = document.getElementById('gn-conv-select');
    if (select && snap) {
      const currentVal = state.prefs?.selectedConvId || '';
      const opts = [`<option value="">自动跟随当前工作区会话</option>`];
      for (const c of snap.conversations || []) {
        const prefix = c.matchesWorkspace ? '★ ' : '';
        const st = c.state === 'eat' ? '🍚 ' : (c.state === 'wait' ? '⚠️ ' : '');
        const label = `${prefix}${st}${c.title} (${c.contextPct}%)`;
        opts.push(`<option value="${escHtml(c.id)}" ${currentVal === c.id ? 'selected' : ''}>${escHtml(label)}</option>`);
      }
      const nextHtml = opts.join('');
      if (select.dataset.hash !== nextHtml) {
        select.innerHTML = nextHtml;
        select.dataset.hash = nextHtml;
      }
    }

    const emptyEl = document.getElementById('gn-empty-tip');
    const metricsEl = document.getElementById('gn-metrics-wrap');
    if (!act) {
      if (emptyEl) emptyEl.style.display = 'block';
      if (metricsEl) metricsEl.style.display = 'none';
      return;
    }
    if (emptyEl) emptyEl.style.display = 'none';
    if (metricsEl) metricsEl.style.display = 'block';

    const ctxLabel = document.getElementById('gn-ctx-val');
    const ctxFill = document.getElementById('gn-ctx-fill');
    if (ctxLabel) {
      const compactTag = act.compactCount > 0 ? ` · 压缩×${act.compactCount}` : '';
      ctxLabel.textContent = `${act.contextPct}% (${fmtTokens(act.currentTokens)} / ${fmtTokens(act.contextCeiling)})${compactTag}`;
    }
    if (ctxFill) {
      ctxFill.style.width = `${Math.min(100, act.contextPct)}%`;
      ctxFill.style.background = pctColor(act.contextPct);
    }

    const setTxt = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.textContent = v;
    };
    setTxt('gn-kv-session', fmtTokens(act.totalTokens));
    setTxt('gn-kv-session-sub', `缓存命中 ${act.cacheHitPct}%`);
    setTxt('gn-kv-rolling', fmtTokens(rol.tokens5h || 0));
    setTxt('gn-kv-rolling-sub', `今日 ${fmtTokens(rol.tokensToday || 0)} · 7d ${fmtTokens(rol.tokens7d || 0)}`);
    setTxt('gn-kv-speed', act.speedTokPerSec ? `${act.speedTokPerSec} tok/s` : '-- tok/s');
    setTxt('gn-kv-speed-sub', `${act.promptCount} 轮 · ${act.stepCount} 步`);
    setTxt('gn-kv-pats', `${state.prefs?.patCount || 0} 次`);
    setTxt('gn-kv-pats-sub', state.prefs?.skin === 'heterochromia' ? '粉金异瞳皮肤' : '经典紫瞳皮肤');
  }

  function renderSettings() {
    const p = state.prefs;
    const panel = document.getElementById('gn-settings');
    const btn = document.getElementById('gn-btn-settings-top');
    if (panel) panel.classList.toggle('is-open', state.settingsOpen);
    if (btn) btn.classList.toggle('is-active', state.settingsOpen);
    if (!p || !panel) return;

    panel.querySelectorAll('[data-skin]').forEach((el) => {
      el.classList.toggle('is-active', el.dataset.skin === p.skin);
    });
    panel.querySelectorAll('[data-autohide]').forEach((el) => {
      el.classList.toggle('is-active', Number(el.dataset.autohide) === Number(p.bubbleAutoHideSec));
    });
    panel.querySelectorAll('[data-soundset]').forEach((el) => {
      el.classList.toggle('is-active', el.dataset.soundset === p.soundSet);
    });

    const sizeSlider = document.getElementById('gn-set-size');
    const sizeVal = document.getElementById('gn-set-size-val');
    if (sizeSlider) sizeSlider.value = String(p.size);
    if (sizeVal) sizeVal.textContent = `${p.size}px`;

    const opSlider = document.getElementById('gn-set-opacity');
    const opVal = document.getElementById('gn-set-opacity-val');
    if (opSlider) opSlider.value = String(Math.round(p.opacity * 100));
    if (opVal) opVal.textContent = `${Math.round(p.opacity * 100)}%`;

    const volSlider = document.getElementById('gn-set-vol');
    const volVal = document.getElementById('gn-set-vol-val');
    if (volSlider) volSlider.value = String(Math.round(p.volume * 100));
    if (volVal) volVal.textContent = `${Math.round(p.volume * 100)}%`;

    const bScaleVal = document.getElementById('gn-set-bscale-val');
    if (bScaleVal) bScaleVal.textContent = `${Math.round(p.bubbleScale * 100)}%`;
    const fScaleVal = document.getElementById('gn-set-fscale-val');
    if (fScaleVal) fScaleVal.textContent = `${Math.round(p.bubbleFontScale * 100)}%`;

    const bindCheck = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.checked = Boolean(val);
    };
    bindCheck('gn-chk-sound', p.soundEnabled);
    bindCheck('gn-chk-turn-bubble', p.turnCostBubble);
    bindCheck('gn-chk-easter', p.completionEasterEgg);
    bindCheck('gn-chk-review', p.reviewAlertEnabled);
    bindCheck('gn-chk-review-sound', p.reviewAlertSound);

    const listEl = document.getElementById('gn-dialogue-list');
    if (listEl) {
      if (!p.customDialogues.length) {
        listEl.innerHTML = '<div style="font-size:10px;color:var(--gn-muted)">暂无自定义台词，添加后会随机加入猫娘气泡。</div>';
      } else {
        listEl.innerHTML = p.customDialogues
          .map((txt, idx) => `
            <div class="gn-dialogue-item">
              <span>${escHtml(txt)}</span>
              <button class="gn-dialogue-del" data-del-dialogue="${idx}" title="删除">✕</button>
            </div>
          `)
          .join('');
      }
    }
  }

  function savePrefs(patch) {
    state.prefs = { ...(state.prefs || {}), ...patch };
    const keys = Object.keys(patch || {});
    if (keys.length === 1 && keys[0] === 'patCount') {
      const patsEl = document.getElementById('gn-kv-pats');
      if (patsEl) patsEl.textContent = `${state.prefs.patCount || 0} 次`;
      vscode.postMessage({ type: 'savePrefs', patch });
      return;
    }
    applyVisualVars();
    renderFrames();
    renderTelemetry();
    if (state.settingsOpen) renderSettings();
    vscode.postMessage({ type: 'savePrefs', patch });
  }

  function triggerPokeBounce(isCombo) {
    const animEl = document.querySelector('.gn-avatar-anim');
    if (!animEl || typeof animEl.animate !== 'function') return;
    state.pokeDir = -state.pokeDir;
    const d = state.pokeDir;
    try {
      if (state.pokeAnim) state.pokeAnim.cancel();
      const keyframes = isCombo
        ? [
            { transform: `translateY(0px) scale(1.07, 0.89) rotate(${(-3.2 * d).toFixed(2)}deg)`, offset: 0 },
            { transform: `translateY(-5px) scale(0.94, 1.07) rotate(${(3.2 * d).toFixed(2)}deg)`, offset: 0.22 },
            { transform: `translateY(-1px) scale(1.035, 0.965) rotate(${(-2.0 * d).toFixed(2)}deg)`, offset: 0.48 },
            { transform: `translateY(-2.5px) scale(0.985, 1.02) rotate(${(1.1 * d).toFixed(2)}deg)`, offset: 0.74 },
            { transform: 'translateY(0px) scale(1, 1) rotate(0deg)', offset: 1 }
          ]
        : [
            { transform: `translateY(0px) scale(1.06, 0.90) rotate(${(-2.8 * d).toFixed(2)}deg)`, offset: 0 },
            { transform: `translateY(-3.8px) scale(0.95, 1.06) rotate(${(2.6 * d).toFixed(2)}deg)`, offset: 0.24 },
            { transform: `translateY(-0.8px) scale(1.025, 0.975) rotate(${(-1.6 * d).toFixed(2)}deg)`, offset: 0.50 },
            { transform: `translateY(-0.5px) scale(0.992, 1.012) rotate(${(0.75 * d).toFixed(2)}deg)`, offset: 0.76 },
            { transform: 'translateY(0px) scale(1, 1) rotate(0deg)', offset: 1 }
          ];
      state.pokeAnim = animEl.animate(keyframes, {
        duration: isCombo ? 620 : 520,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
      });
    } catch {}
  }

  // ---- Interaction Flows ----
  function handlePokeClick() {
    const now = Date.now();
    if (now - state.lastPokeAt < 1100) state.pokeCombo += 1;
    else state.pokeCombo = 1;
    state.lastPokeAt = now;

    const nextPats = (state.prefs?.patCount || 0) + 1;
    savePrefs({ patCount: nextPats });

    const isCombo = state.pokeCombo >= 3;
    if (isCombo) {
      state.pokeCombo = 0;
      state.pokeUntil = 0;
      state.celebrateUntil = now + 2600;
      if (state.celebrateTimer) clearTimeout(state.celebrateTimer);
      state.celebrateTimer = setTimeout(() => {
        state.celebrateUntil = 0;
        renderFrames();
      }, 2650);
      spawnParticles(8, true);
      playSound('combo_chime', 'release');
    } else {
      state.pokeUntil = now + 1150;
      if (state.pokeTimer) clearTimeout(state.pokeTimer);
      state.pokeTimer = setTimeout(() => {
        state.pokeUntil = 0;
        renderFrames();
      }, 1200);
      spawnParticles(4, false);
    }

    // 3-stage cycle: 0 -> 1 (stats) -> 2 (dialogue) -> 0 (close)
    if (state.bubbleStage === 1) {
      state.currentDialogue = pickNextDialogue();
      state.bubbleStage = 2;
      scheduleBubbleAutoHide();
    } else if (state.bubbleStage === 2) {
      state.bubbleStage = 0;
      clearBubbleTimer();
    } else {
      state.bubbleStage = 1;
      scheduleBubbleAutoHide();
    }

    renderFrames();
    triggerPokeBounce(isCombo);
    renderBubble();
  }

  function handleBubbleClick() {
    if (state.bubbleStage === 1) {
      state.currentDialogue = pickNextDialogue();
      state.bubbleStage = 2;
      scheduleBubbleAutoHide();
      renderBubble();
    } else if (state.bubbleStage === 2 || state.bubbleStage === 3) {
      state.bubbleStage = 0;
      clearBubbleTimer();
      renderBubble();
    }
  }

  function handleSnapshotUpdate(snap, isInitial) {
    state.snapshot = snap;

    // 1. Check Review / Permission Wait Alert
    const wait = snap?.activeWait || null;
    if (wait) {
      state.activeReview = wait;
      if (!isInitial && state.prefs?.reviewAlertEnabled && wait.key !== state.lastAlertKey) {
        state.lastAlertKey = wait.key;
        state.bubbleStage = 4;
        scheduleBubbleAutoHide(4000);
        if (state.prefs?.reviewAlertSound) {
          playSound('review_alert', 'alert');
        }
      }
    } else {
      state.activeReview = null;
      if (state.bubbleStage === 4) {
        state.bubbleStage = 0;
        clearBubbleTimer();
      }
    }

    // 2. Check Turn Completion Auto-Broadcast (10s)
    const turn = snap?.active?.lastCompletedTurn || null;
    if (turn && turn.turnKey) {
      if (isInitial) {
        state.lastTurnKey = turn.turnKey;
      } else if (turn.turnKey !== state.lastTurnKey && !wait) {
        state.lastTurnKey = turn.turnKey;
        state.activeTurnSummary = turn;
        if (state.prefs?.completionEasterEgg) {
          state.celebrateUntil = Date.now() + 2600;
          if (state.celebrateTimer) clearTimeout(state.celebrateTimer);
          state.celebrateTimer = setTimeout(() => {
            state.celebrateUntil = 0;
            renderFrames();
          }, 2650);
        }
        if (state.prefs?.completionSound) {
          playSound('combo_chime', 'release');
        }
        if (state.prefs?.turnCostBubble) {
          state.bubbleStage = 3;
          scheduleBubbleAutoHide(10000);
        }
      }
    }

    renderFrames();
    renderBubble();
    renderTelemetry();
  }

  // ---- Wire DOM Events ----
  function bindEvents() {
    const avatarBtn = document.getElementById('gn-avatar-btn');
    const avatarWrap = document.getElementById('gn-avatar-wrap');
    if (avatarBtn && avatarWrap) {
      let downX = 0;
      let downY = 0;
      let startLeft = 0;
      let startTop = 0;
      let isDown = false;
      let isDragging = false;

      avatarBtn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        isDown = true;
        isDragging = false;
        downX = e.clientX;
        downY = e.clientY;
        const rect = avatarWrap.getBoundingClientRect();
        startLeft = rect.left;
        startTop = rect.top;
        avatarBtn.setPointerCapture?.(e.pointerId);
        avatarBtn.classList.add('is-pressed');
        playPokeSound('press');
      });

      avatarBtn.addEventListener('pointermove', (e) => {
        if (!isDown) return;
        const dx = e.clientX - downX;
        const dy = e.clientY - downY;
        if (!isDragging && (Math.abs(dx) >= 5 || Math.abs(dy) >= 5)) {
          isDragging = true;
          avatarBtn.classList.remove('is-pressed');
          avatarWrap.classList.add('is-free-floating');
        }
        if (isDragging) {
          const maxX = Math.max(0, window.innerWidth - avatarWrap.offsetWidth);
          const maxY = Math.max(0, window.innerHeight - avatarWrap.offsetHeight);
          const nextX = Math.max(0, Math.min(maxX, startLeft + dx));
          const nextY = Math.max(0, Math.min(maxY, startTop + dy));
          avatarWrap.style.left = `${nextX}px`;
          avatarWrap.style.top = `${nextY}px`;
          avatarWrap.classList.toggle('is-flipped-left', nextX < window.innerWidth * 0.25);
        }
      });

      const endPointer = (e, isCancel) => {
        if (!isDown) return;
        isDown = false;
        avatarBtn.classList.remove('is-pressed');
        try { avatarBtn.releasePointerCapture?.(e.pointerId); } catch {}
        if (!isDragging && !isCancel) {
          playPokeSound('release');
          handlePokeClick();
        }
        isDragging = false;
      };

      avatarBtn.addEventListener('pointerup', (e) => {
        if (e.button !== 0) return;
        endPointer(e, false);
      });
      avatarBtn.addEventListener('pointercancel', (e) => endPointer(e, true));
      avatarBtn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        state.settingsOpen = !state.settingsOpen;
        renderSettings();
      });
    }

    const hit = document.getElementById('gn-thought-hit');
    if (hit) {
      hit.addEventListener('click', () => handleBubbleClick());
      hit.addEventListener('mouseenter', () => { state.bubbleHovered = true; });
      hit.addEventListener('mouseleave', () => { state.bubbleHovered = false; });
    }

    const bindClick = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', fn);
    };

    bindClick('gn-btn-observer-top', () => vscode.postMessage({ type: 'openObserver' }));
    bindClick('gn-btn-heatmap-top', () => vscode.postMessage({ type: 'openHeatmap' }));
    bindClick('gn-btn-refresh-top', () => vscode.postMessage({ type: 'refresh' }));
    bindClick('gn-btn-settings-top', () => {
      state.settingsOpen = !state.settingsOpen;
      renderSettings();
    });
    bindClick('gn-btn-open-observer', () => vscode.postMessage({ type: 'openObserver' }));
    bindClick('gn-btn-open-heatmap', () => vscode.postMessage({ type: 'openHeatmap' }));
    bindClick('gn-btn-toggle-overlay', () => vscode.postMessage({ type: 'toggleOverlay' }));
    bindClick('gn-btn-reset-overlay', () => vscode.postMessage({ type: 'resetOverlayPos' }));

    const select = document.getElementById('gn-conv-select');
    if (select) {
      select.addEventListener('change', () => {
        savePrefs({ selectedConvId: select.value || '' });
        vscode.postMessage({ type: 'refresh' });
      });
    }

    const settings = document.getElementById('gn-settings');
    if (settings) {
      settings.addEventListener('click', (e) => {
        const t = e.target.closest('button');
        if (!t) return;
        if (t.dataset.skin) return savePrefs({ skin: t.dataset.skin });
        if (t.dataset.autohide !== undefined) return savePrefs({ bubbleAutoHideSec: Number(t.dataset.autohide) });
        if (t.dataset.soundset) {
          savePrefs({ soundSet: t.dataset.soundset });
          setTimeout(() => playPokeSound('release'), 40);
          return;
        }
        if (t.dataset.bscaleStep) {
          const cur = Number(state.prefs?.bubbleScale) || 1;
          const next = t.dataset.bscaleStep === 'reset' ? 1 : Math.max(0.65, Math.min(1.5, cur + Number(t.dataset.bscaleStep)));
          return savePrefs({ bubbleScale: Math.round(next * 100) / 100 });
        }
        if (t.dataset.fscaleStep) {
          const cur = Number(state.prefs?.bubbleFontScale) || 1;
          const next = t.dataset.fscaleStep === 'reset' ? 1 : Math.max(0.75, Math.min(1.5, cur + Number(t.dataset.fscaleStep)));
          return savePrefs({ bubbleFontScale: Math.round(next * 100) / 100 });
        }
        if (t.dataset.pickFrame) {
          vscode.postMessage({ type: 'pickCustomFrame', frameKey: t.dataset.pickFrame });
          return;
        }
        if (t.id === 'gn-btn-reset-frames') {
          vscode.postMessage({ type: 'resetCustomFrames' });
          return;
        }
        if (t.id === 'gn-btn-pick-audio') {
          vscode.postMessage({ type: 'pickCustomAudio' });
          return;
        }
        if (t.dataset.delDialogue !== undefined) {
          const idx = Number(t.dataset.delDialogue);
          const list = [...(state.prefs?.customDialogues || [])];
          list.splice(idx, 1);
          savePrefs({ customDialogues: list });
        }
      });
    }

    const sizeSlider = document.getElementById('gn-set-size');
    if (sizeSlider) sizeSlider.addEventListener('input', () => savePrefs({ size: Number(sizeSlider.value) }));

    const opSlider = document.getElementById('gn-set-opacity');
    if (opSlider) opSlider.addEventListener('input', () => savePrefs({ opacity: Number(opSlider.value) / 100 }));

    const volSlider = document.getElementById('gn-set-vol');
    if (volSlider) volSlider.addEventListener('input', () => savePrefs({ volume: Number(volSlider.value) / 100 }));

    const bindCheck = (id, key) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('change', () => savePrefs({ [key]: el.checked }));
    };
    bindCheck('gn-chk-sound', 'soundEnabled');
    bindCheck('gn-chk-turn-bubble', 'turnCostBubble');
    bindCheck('gn-chk-easter', 'completionEasterEgg');
    bindCheck('gn-chk-review', 'reviewAlertEnabled');
    bindCheck('gn-chk-review-sound', 'reviewAlertSound');

    const addForm = document.getElementById('gn-dialogue-form');
    const addInput = document.getElementById('gn-dialogue-input');
    if (addForm && addInput) {
      addForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const txt = addInput.value.trim();
        if (!txt) return;
        const list = [...(state.prefs?.customDialogues || []), txt];
        addInput.value = '';
        savePrefs({ customDialogues: list });
      });
    }
  }

  // ---- Messages from Extension Host ----
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'boot') {
      state.prefs = msg.prefs;
      state.overlaySupported = msg.overlaySupported !== false;
      state.overlayRunning = Boolean(msg.overlayRunning);
      state.skinUris = msg.skinUris || state.skinUris;
      state.customFrameUris = msg.customFrameUris || {};
      state.soundsB64 = msg.soundsB64 || {};
      state.customAudioB64 = msg.customAudioB64 || '';
      applyVisualVars();
      renderOverlayBar();
      renderSettings();
      handleSnapshotUpdate(msg.snapshot, true);
    } else if (msg.type === 'stateUpdate') {
      if (msg.overlayRunning !== undefined) {
        state.overlayRunning = Boolean(msg.overlayRunning);
        renderOverlayBar();
      }
      if (msg.prefs) {
        state.prefs = msg.prefs;
        applyVisualVars();
        if (state.settingsOpen) renderSettings();
      }
      if (msg.customFrameUris) state.customFrameUris = msg.customFrameUris;
      if (msg.customAudioB64 !== undefined) {
        state.customAudioB64 = msg.customAudioB64;
        delete decodedAudio.custom;
      }
      if (msg.snapshot) handleSnapshotUpdate(msg.snapshot, false);
    }
  });

  bindEvents();
  vscode.postMessage({ type: 'ready' });
})();
