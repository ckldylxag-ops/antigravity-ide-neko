'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  TranscriptEngine,
  classifyToolCallsWait,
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

test('classifyToolCallsWait distinguishes immediate question vs delayed run_command', () => {
  const q = classifyToolCallsWait([{ name: 'ask_question', args: {} }]);
  assert.equal(q.kind, 'question');
  assert.equal(q.delayMs, 0);

  const cmd = classifyToolCallsWait([{ name: 'run_command', args: { WaitMsBeforeAsync: '4000' } }]);
  assert.equal(cmd.kind, 'command');
  assert.equal(cmd.delayMs, 7000);

  const review = classifyToolCallsWait([
    { name: 'write_file', args: { ArtifactMetadata: { RequestFeedback: true } } }
  ]);
  assert.equal(review.kind, 'review');
  assert.equal(review.delayMs, 0);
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
  assert.equal(store.get().skin, 'purple');

  store.save({
    skin: 'heterochromia',
    size: 999, // should clamp to 220
    patCount: 7,
    customDialogues: ['喵喵喵', '喵喵喵', '  工作加油  '],
    customFrames: { idle: '/tmp/a.png' }
  });

  const reloaded = new PrefsStore(dir);
  assert.equal(reloaded.get().skin, 'heterochromia');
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
