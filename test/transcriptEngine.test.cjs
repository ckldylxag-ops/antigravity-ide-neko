'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  TranscriptEngine,
  classifyToolCallsWait,
  isTurboPermissionPreset,
  formatModelLabel,
  formatLocalDateKey
} = require('../src/transcriptEngine');
const { PrefsStore } = require('../src/prefsStore');

function makeTempBrain() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-neko-test-'));
  fs.mkdirSync(path.join(root, 'brain'), { recursive: true });
  return root;
}

function writeConversation(appDataDir, convId, lines) {
  const logDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const fp = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(fp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return fp;
}

test('formatModelLabel formats Gemini 4 and generic slugs cleanly', () => {
  assert.equal(formatModelLabel('gemini-4-neon-xhigh'), 'Gemini 4 Neon (XHigh)');
  assert.equal(formatModelLabel('gemini-4-hydrogen-medium'), 'Gemini 4 Hydrogen (Medium)');
  assert.equal(formatModelLabel('claude-sonnet-4-5'), 'Claude Sonnet 4 5');
});

test('classifyToolCallsWait distinguishes immediate confirmations, bypass commands, and delayed tools', () => {
  const q = classifyToolCallsWait([{ name: 'ask_question', args: {} }]);
  assert.equal(q.kind, 'question');
  assert.equal(q.delayMs, 0);

  const cmd = classifyToolCallsWait([{ name: 'run_command', args: { WaitMsBeforeAsync: '4000' } }]);
  assert.equal(cmd.kind, 'command');
  assert.equal(cmd.delayMs, 6500);

  const bypassCmd = classifyToolCallsWait([{ name: 'run_command', args: { BypassSandbox: '"true"', WaitMsBeforeAsync: '8000' } }]);
  assert.equal(bypassCmd.kind, 'command');
  assert.equal(bypassCmd.delayMs, 1500);

  // Slow sibling tool like search_web adds extra buffer in non-Turbo mode
  const cmdWithWeb = classifyToolCallsWait([
    { name: 'search_web', args: { query: '"test"' } },
    { name: 'run_command', args: { WaitMsBeforeAsync: '5000' } }
  ]);
  assert.equal(cmdWithWeb.kind, 'command');
  assert.equal(cmdWithWeb.delayMs, 13500);

  const reviewObj = classifyToolCallsWait([
    { name: 'write_file', args: { ArtifactMetadata: { RequestFeedback: true } } }
  ]);
  assert.equal(reviewObj.kind, 'review');
  assert.equal(reviewObj.delayMs, 0);

  const reviewEscaped = classifyToolCallsWait([
    { name: 'write_file', args: { ArtifactMetadata: '"{\\"RequestFeedback\\":true,\\"UserFacing\\":true}"' } }
  ]);
  assert.equal(reviewEscaped.kind, 'review');
  assert.equal(reviewEscaped.delayMs, 0);

  const notify = classifyToolCallsWait([
    { name: 'notify_user', args: { BlockedOnUser: '"true"' } }
  ]);
  assert.equal(notify.kind, 'review');
  assert.equal(notify.delayMs, 0);

  // Mixed batch picks the earliest confirmation-gated tool delay instead of the slowest
  const mixed = classifyToolCallsWait([
    { name: 'read_file', args: { Path: '"a.js"' } },
    { name: 'run_command', args: { BypassSandbox: 'true', WaitMsBeforeAsync: '5000' } }
  ]);
  assert.equal(mixed.kind, 'command');
  assert.equal(mixed.delayMs, 1500);

  // Turbo preset suppresses heuristic waits for run_command & file ops, while preserving explicit prompts
  assert.equal(isTurboPermissionPreset('AGENT_PERMISSION_PRESET_TURBO'), true);
  assert.equal(isTurboPermissionPreset('AGENT_PERMISSION_PRESET_AUTO'), false);

  const turboCmd = classifyToolCallsWait(
    [{ name: 'run_command', args: { BypassSandbox: 'true', WaitMsBeforeAsync: '5000' } }],
    { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' }
  );
  assert.equal(turboCmd.kind, '');

  const turboRead = classifyToolCallsWait(
    [{ name: 'read_file', args: { Path: '"a.js"' } }],
    { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' }
  );
  assert.equal(turboRead.kind, '');

  const turboAsk = classifyToolCallsWait(
    [{ name: 'ask_question', args: {} }],
    { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' }
  );
  assert.equal(turboAsk.kind, 'question');
  assert.equal(turboAsk.delayMs, 0);

  const turboReview = classifyToolCallsWait(
    [{ name: 'write_file', args: { ArtifactMetadata: { RequestFeedback: true } } }],
    { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' }
  );
  assert.equal(turboReview.kind, 'review');
  assert.equal(turboReview.delayMs, 0);
});

test('TranscriptEngine preserves wait state when sibling parallel tool finishes before blocked tool', () => {
  const appDataDir = makeTempBrain();
  const convId = '33333333-4444-5555-6666-777777777777';
  const now = Date.now();
  const t0 = new Date(now - 10000).toISOString();
  const t1 = new Date(now - 5000).toISOString();
  const t2 = new Date(now - 4000).toISOString();

  const fp = writeConversation(appDataDir, convId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: t0,
      content: '<USER_REQUEST>测试并行工具待确认</USER_REQUEST>'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t1,
      model: 'gemini-4-neon-xhigh',
      tool_calls: [
        { name: 'update_focus', args: { focus: '"Working"' } },
        { name: 'run_command', args: { CommandLine: '"pnpm install"', BypassSandbox: 'true', WaitMsBeforeAsync: '5000' } }
      ]
    }
  ]);

  const engine = new TranscriptEngine({ appDataDir });
  assert.equal(engine.refreshConversation(convId, appDataDir), true);

  // Right after PLANNER_RESPONSE, delayMs is 1500 -> getNextWaitDelayMs reports remaining wait time
  const rem = engine.getNextWaitDelayMs(now + 200);
  assert.ok(rem !== null && rem > 0 && rem <= 1500);
  assert.equal(engine.getSnapshot('', now + 200, { skipRefresh: true }).pose, 'eat');

  // Sibling tool update_focus completes (GENERIC step 2) while run_command (step 3) is still awaiting confirmation!
  fs.appendFileSync(
    fp,
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: t2,
      content: 'OK'
    }) + '\n',
    'utf8'
  );
  assert.equal(engine.refreshConversation(convId, appDataDir), true);

  // Even after GENERIC step 2 completed, run_command is still pending and triggers wait once 1500ms elapses
  const waitSnap = engine.getSnapshot('', now + 1800, { skipRefresh: true });
  assert.equal(waitSnap.pose, 'wait');
  assert.ok(waitSnap.activeWait);
  assert.equal(waitSnap.activeWait.kind, 'command');
  assert.equal(waitSnap.activeWait.stepIndex, 1);

  // Once run_command finishes (GENERIC step 3), wait clears immediately
  fs.appendFileSync(
    fp,
    JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(now).toISOString(),
      content: 'Command exited with code 0.'
    }) + '\n',
    'utf8'
  );
  assert.equal(engine.refreshConversation(convId, appDataDir), true);
  const doneSnap = engine.getSnapshot('', now + 2000, { skipRefresh: true });
  assert.equal(doneSnap.activeWait, null);
  assert.equal(doneSnap.pose, 'eat');

  fs.rmSync(appDataDir, { recursive: true, force: true });
});

test('TranscriptEngine immediately triggers wait on explicit WAITING status and OverlayController compacts snapshot payload', () => {
  const { OverlayController } = require('../src/overlayController');
  const appDataDir = makeTempBrain();
  const convId = '44444444-5555-6666-7777-888888888888';
  const now = Date.now();

  writeConversation(appDataDir, convId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(now - 2000).toISOString(),
      content: '<USER_REQUEST>测试显式等待状态</USER_REQUEST>'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(now - 500).toISOString(),
      model: 'gemini-4-neon-xhigh',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo hi"', WaitMsBeforeAsync: '8000' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'WAITING_FOR_USER',
      created_at: new Date(now).toISOString(),
      content: ''
    }
  ]);

  const engine = new TranscriptEngine({ appDataDir });
  engine.refresh(true);
  const snap = engine.getSnapshot('', now + 10, { skipRefresh: true });
  assert.equal(snap.pose, 'wait');
  assert.ok(snap.activeWait);
  assert.equal(snap.activeWait.kind, 'command');

  const ctrl = new OverlayController(process.cwd(), null);
  const compact = ctrl._compactSnapshot(snap);
  assert.equal(compact.pose, 'wait');
  assert.deepEqual(compact.activeWait, snap.activeWait);
  assert.equal('conversations' in compact, false);
  assert.equal('waitingAlerts' in compact, false);

  fs.rmSync(appDataDir, { recursive: true, force: true });
});

test('TranscriptEngine detects Turbo permission_preset from annotations pbtxt and suppresses false command wait alerts', () => {
  const appDataDir = makeTempBrain();
  const convId = '55555555-6666-7777-8888-999999999999';
  const now = Date.now();
  const annDir = path.join(appDataDir, 'annotations');
  fs.mkdirSync(annDir, { recursive: true });
  const annPath = path.join(annDir, `${convId}.pbtxt`);

  // Conversation starts with Turbo preset enabled in annotations pbtxt
  fs.writeFileSync(
    annPath,
    'title:"Turbo Test" permission_preset:AGENT_PERMISSION_PRESET_TURBO\n',
    'utf8'
  );

  const fp = writeConversation(appDataDir, convId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(now - 5000).toISOString(),
      content: '<USER_REQUEST>在 Turbo 模式下运行命令</USER_REQUEST>'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(now - 1000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"npm test"', WaitMsBeforeAsync: '5000', BypassSandbox: 'true' } }
      ]
    }
  ]);

  const engine = new TranscriptEngine({ appDataDir });
  engine.refresh(true);

  // Even 15 seconds into a long-running command, Turbo mode stays in 'eat' and NEVER fires fake command wait
  const snapLong = engine.getSnapshot('', now + 15000, { skipRefresh: true });
  assert.equal(snapLong.pose, 'eat');
  assert.equal(snapLong.activeWait, null);
  assert.equal(engine.getNextWaitDelayMs(now + 100), null);

  // Explicit ask_question in the same Turbo conversation STILL triggers wait immediately!
  fs.appendFileSync(
    fp,
    [
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        content: 'Command exited with code 0.'
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now + 100).toISOString(),
        model: 'gemini-4-neon-xhigh',
        tool_calls: [{ name: 'ask_question', args: {} }]
      })
    ].join('\n') + '\n',
    'utf8'
  );
  assert.equal(engine.refreshConversation(convId, appDataDir), true);
  const askSnap = engine.getSnapshot('', now + 200, { skipRefresh: true });
  assert.equal(askSnap.pose, 'wait');
  assert.ok(askSnap.activeWait);
  assert.equal(askSnap.activeWait.kind, 'question');

  // Complete convId's ask_question before testing convId2 dynamic preset switch
  fs.appendFileSync(
    fp,
    JSON.stringify({
      step_index: 4,
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(now + 250).toISOString(),
      content: 'A1: OK'
    }) + '\n',
    'utf8'
  );
  assert.equal(engine.refreshConversation(convId, appDataDir), true);

  // Switching preset dynamically from non-Turbo to Turbo clears pending run_command wait on next annotation refresh
  const convId2 = '66666666-7777-8888-9999-aaaaaaaaaaaa';
  writeConversation(appDataDir, convId2, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(now - 2000).toISOString(),
      content: '<USER_REQUEST>动态切换 Turbo</USER_REQUEST>'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(now - 500).toISOString(),
      model: 'gemini-4-neon-xhigh',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"dir"', WaitMsBeforeAsync: '2000' } }]
    }
  ]);
  engine.refresh(true);
  assert.equal(engine.getSnapshot(convId2, now + 6000, { skipRefresh: true }).pose, 'wait');

  fs.writeFileSync(
    path.join(annDir, `${convId2}.pbtxt`),
    'title:"Dynamic Turbo" permission_preset:AGENT_PERMISSION_PRESET_TURBO\n',
    'utf8'
  );
  assert.equal(engine.refreshConversation(convId2, appDataDir), true);
  const afterTurboSnap = engine.getSnapshot(convId2, now + 6000, { skipRefresh: true });
  assert.equal(afterTurboSnap.activeWait, null);
  assert.equal(afterTurboSnap.pose, 'eat');

  fs.rmSync(appDataDir, { recursive: true, force: true });
});

test('TranscriptEngine parses incremental updates, state machine, median tok/s, breakdown & heatmap', () => {
  const appDataDir = makeTempBrain();
  const convId = '11111111-2222-3333-4444-555555555555';
  const now = Date.now();
  const t0 = new Date(now - 30000).toISOString();
  const t1 = new Date(now - 20000).toISOString();
  const t2 = new Date(now - 18000).toISOString();
  const t3 = new Date(now - 8000).toISOString();

  const fp = writeConversation(appDataDir, convId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: t0,
      content: '<USER_REQUEST>\n帮我重构项目\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nActive Document: d:\\work\\my-project\\src\\app.py\n</ADDITIONAL_METADATA>'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t1,
      model: 'gemini-4-neon-xhigh',
      input_tokens: 15000,
      cache_read_tokens: 0,
      output_tokens: 500,
      tool_calls: [
        { name: 'read_file', args: { Path: '"C:/Users/demo/.gemini/antigravity/builtin/skills/plugin/SKILL.md"' } },
        { name: 'read_file', args: { Path: '"d:/work/my-project/src/app.py"' } }
      ]
    }
  ]);

  const engine = new TranscriptEngine({
    appDataDir,
    workspaceFolders: ['d:\\work\\my-project']
  });

  // After step 1 with read_file and <5s elapsed since file write, pose is 'eat'
  let snap = engine.getSnapshot('', now + 1000);
  assert.equal(snap.hasData, true);
  assert.equal(snap.active.matchesWorkspace, true);
  assert.equal(snap.active.projectName, 'my-project');
  assert.equal(snap.active.modelLabel, 'Gemini 4 Neon (XHigh)');
  assert.equal(snap.pose, 'eat');

  // If still stuck on read_file after >5s grace, transitions to 'wait'
  const waitSnap = engine.getSnapshot('', now + 6000);
  assert.equal(waitSnap.pose, 'wait');
  assert.ok(waitSnap.activeWait);
  assert.equal(waitSnap.activeWait.projectName, 'my-project');

  // Append tool output + completed final reply (incremental read!)
  const appended = [
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: t2,
      content: 'x'.repeat(4000)
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: t2,
      content: 'y'.repeat(8000)
    },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t3,
      model: 'gemini-4-neon-xhigh',
      input_tokens: 5000,
      cache_read_tokens: 15000,
      output_tokens: 800,
      content: '重构完成了喵！'
    }
  ];
  fs.appendFileSync(fp, appended.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  engine.refresh(true);
  snap = engine.getSnapshot('', now);
  assert.equal(snap.pose, 'idle');
  assert.equal(snap.active.currentTokens, 20000);
  assert.equal(snap.active.totalInputTokens, 20000);
  assert.equal(snap.active.totalCacheReadTokens, 15000);
  assert.equal(snap.active.totalOutputTokens, 1300);
  assert.equal(snap.active.totalTokens, 36300);
  // Cache hit rate: 15000 / (20000 + 15000) = 42.9%
  assert.equal(snap.active.cacheHitPct, 42.9);
  // Median speed: step1 = 500/10s = 50, step4 = 800/10s = 80 -> median = 65
  assert.equal(snap.active.speedTokPerSec, 65);
  assert.ok(snap.active.lastCompletedTurn);
  assert.equal(snap.active.lastCompletedTurn.deltaTokens, 36300);

  // Breakdown check
  const bd = engine.getConversationBreakdown(convId);
  assert.equal(bd.activeSkills.length, 1);
  assert.equal(bd.activeSkills[0].name, 'plugin');
  assert.equal(bd.topFiles.length, 1);
  assert.equal(bd.topFiles[0].label, 'src/app.py');
  assert.equal(bd.heaviestSteps.length, 2);

  // Daily heatmap check
  const daily = engine.getDailyTokenStats(126, now);
  assert.equal(daily.cells.length, 126);
  const todayKey = formatLocalDateKey(now);
  const todayCell = daily.cells.find((c) => c.date === todayKey);
  assert.ok(todayCell);
  assert.equal(todayCell.totalTokens, 36300);
  assert.equal(daily.summary.todayTokens, 36300);
  assert.equal(daily.summary.streakDays, 1);

  fs.rmSync(appDataDir, { recursive: true, force: true });
});

test('PrefsStore saves, reloads, normalizes values and resets custom frames', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-neko-prefs-'));
  const store = new PrefsStore(dir);
  assert.equal(store.get().skin, 'heterochromia');
  assert.equal(store.get().soundSet, 'nya');

  store.save({
    skin: 'purple',
    soundSet: 'boing',
    size: 999, // should clamp to 220
    patCount: 7,
    customDialogues: ['喵喵喵', '喵喵喵', '  工作加油  '],
    customFrames: { idle: '/tmp/a.png' }
  });

  const reloaded = new PrefsStore(dir);
  assert.equal(reloaded.get().skin, 'purple');
  assert.equal(reloaded.get().soundSet, 'boing');
  assert.equal(reloaded.get().size, 220);
  assert.equal(reloaded.get().patCount, 7);
  assert.deepEqual(reloaded.get().customDialogues, ['喵喵喵', '工作加油']);
  assert.equal(reloaded.get().customFrames.idle, '/tmp/a.png');

  reloaded.resetCustomFrames();
  assert.equal(reloaded.get().customFrames.idle, '');

  reloaded.save({ overlayEnabled: false, overlayX: 1200.4, overlayY: 680.8 });
  const reloaded2 = new PrefsStore(dir);
  assert.equal(reloaded2.get().overlayEnabled, false);
  assert.equal(reloaded2.get().overlayX, 1200);
  assert.equal(reloaded2.get().overlayY, 681);

  fs.rmSync(dir, { recursive: true, force: true });
});
