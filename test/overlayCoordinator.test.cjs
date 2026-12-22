'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { OverlayCoordinator } = require('../src/overlayCoordinator');
const { PrefsStore } = require('../src/prefsStore');
const { TranscriptEngine } = require('../src/transcriptEngine');

test('OverlayCoordinator single mode: elects one owner, preserves last focused IDE window when unfocused, and fails over cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-neko-coord-single-'));
  try {
    const alivePids = new Set([1001, 1002]);
    const isPidAlive = (pid) => alivePids.has(Number(pid));

    const win1 = new OverlayCoordinator(dir, { windowId: 'win-1', pid: 1001, isPidAlive, ownerStaleMs: 8000 });
    const win2 = new OverlayCoordinator(dir, { windowId: 'win-2', pid: 1002, isPidAlive, ownerStaleMs: 8000 });

    const t0 = 1_700_000_000_000;
    const e1 = win1.tryAcquireOrRenewOwner(t0);
    assert.equal(e1.isOwner, true);
    assert.equal(win1.isOwner(), true);

    // Second window should NOT become owner while window 1 is alive
    const e2 = win2.tryAcquireOrRenewOwner(t0 + 500);
    assert.equal(e2.isOwner, false);
    assert.equal(win2.isOwner(), false);
    assert.equal(win2.isAnyLiveOwner(t0 + 500), true);

    // Window 1 gains focus -> recorded
    win1.reportFocusedWindow({
      workspaceFolders: ['D:\\projects\\alpha'],
      workspaceName: 'alpha',
      selectedConvId: ''
    }, {}, t0 + 600);
    assert.equal(win1.readFocusedWindow().workspaceName, 'alpha');

    // Window 2 gains focus -> updates focused_window.json
    win2.reportFocusedWindow({
      workspaceFolders: ['D:\\projects\\beta'],
      workspaceName: 'beta',
      selectedConvId: 'conv-beta'
    }, {}, t0 + 1200);
    const focused = win1.readFocusedWindow();
    assert.equal(focused.windowId, 'win-2');
    assert.equal(focused.workspaceName, 'beta');
    assert.deepEqual(focused.workspaceFolders, ['D:\\projects\\beta']);
    assert.equal(focused.selectedConvId, 'conv-beta');

    // Both windows lose focus (neither calls reportFocusedWindow) -> still reuses last focused window (win-2)
    assert.equal(win1.readFocusedWindow().windowId, 'win-2');

    // Unfocused win-1 calling reportFocusedWindow with onlyIfCurrentSelf must NOT steal focus from win-2
    win1.reportFocusedWindow({
      workspaceFolders: ['D:\\projects\\alpha'],
      workspaceName: 'alpha',
      selectedConvId: 'conv-alpha'
    }, { onlyIfCurrentSelf: true }, t0 + 1500);
    assert.equal(win1.readFocusedWindow().windowId, 'win-2');

    // Window 1 exits -> Window 2 fails over and takes ownership cleanly
    alivePids.delete(1001);
    const e2Takeover = win2.tryAcquireOrRenewOwner(t0 + 2000);
    assert.equal(e2Takeover.isOwner, true);
    assert.equal(win2.isOwner(), true);

    // If Window 2 (last focused) exits, readFocusedWindow returns null so another window falls back safely
    alivePids.delete(1002);
    assert.equal(win1.readFocusedWindow(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OverlayCoordinator multi mode: assigns non-overlapping slots (0, 1, 2) and recycles released slots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-neko-coord-multi-'));
  try {
    const alivePids = new Set([2001, 2002, 2003]);
    const isPidAlive = (pid) => alivePids.has(Number(pid));
    const t0 = 1_700_000_000_000;

    const w1 = new OverlayCoordinator(dir, { windowId: 'w1', pid: 2001, isPidAlive });
    const w2 = new OverlayCoordinator(dir, { windowId: 'w2', pid: 2002, isPidAlive });
    const w3 = new OverlayCoordinator(dir, { windowId: 'w3', pid: 2003, isPidAlive });

    const s1 = w1.claimOrRenewSlot({ workspaceKey: 'a', workspaceName: 'alpha' }, t0);
    const s2 = w2.claimOrRenewSlot({ workspaceKey: 'b', workspaceName: 'beta' }, t0 + 10);
    assert.equal(s1.slotIndex, 0);
    assert.equal(s2.slotIndex, 1);
    assert.equal(s2.activeWindowCount, 2);

    // Renewing keeps same slot
    assert.equal(w2.claimOrRenewSlot({ workspaceKey: 'b', workspaceName: 'beta' }, t0 + 1000).slotIndex, 1);

    // Release w1 -> slot 0 becomes free and w3 claims slot 0
    w1.releaseSlot();
    const s3 = w3.claimOrRenewSlot({ workspaceKey: 'c', workspaceName: 'gamma' }, t0 + 1500);
    assert.equal(s3.slotIndex, 0);
    assert.equal(s3.activeWindowCount, 2);

    w2.dispose();
    w3.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PrefsStore reloadIfChanged merges cross-window updates without overwriting sibling fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-neko-prefs-multi-'));
  try {
    const storeA = new PrefsStore(dir);
    const storeB = new PrefsStore(dir);

    storeA.save({ skin: 'purple', overlaySlotPositions: { '0': { x: 1200, y: 800 } } });
    assert.equal(storeB.reloadIfChanged(), true);
    assert.equal(storeB.get().skin, 'purple');
    assert.deepEqual(storeB.get().overlaySlotPositions['0'], { x: 1200, y: 800 });

    // Store B writes slot 1 position + size without losing store A's skin or slot 0 position
    storeB.save({ size: 172, overlaySlotPositions: { '1': { x: 20, y: 800 } } });
    assert.equal(storeA.reloadIfChanged(), true);
    assert.equal(storeA.get().skin, 'purple');
    assert.equal(storeA.get().size, 172);
    assert.deepEqual(storeA.get().overlaySlotPositions['0'], { x: 1200, y: 800 });
    assert.deepEqual(storeA.get().overlaySlotPositions['1'], { x: 20, y: 800 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TranscriptEngine getSnapshot supports workspaceFoldersOverride and aggregates background thinking', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-neko-override-'));
  try {
    const now = Date.now();
    const convA = '11111111-1111-4111-8111-111111111111';
    const convB = '22222222-2222-4222-8222-222222222222';
    const logsA = path.join(root, 'brain', convA, '.system_generated', 'logs');
    const logsB = path.join(root, 'brain', convB, '.system_generated', 'logs');
    fs.mkdirSync(logsA, { recursive: true });
    fs.mkdirSync(logsB, { recursive: true });

    // Conv A (project-alpha): idle (completed reply)
    fs.writeFileSync(
      path.join(logsA, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(now - 20000).toISOString(),
          content: '<USER_REQUEST>Work on alpha</USER_REQUEST>\nActive Document: d:\\ws\\project-alpha\\index.js'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(now - 10000).toISOString(),
          model: 'gemini-4-neon-xhigh',
          input_tokens: 1000,
          cache_read_tokens: 5000,
          output_tokens: 100,
          content: 'Done alpha.'
        })
      ].join('\n') + '\n',
      'utf8'
    );

    // Conv B (project-beta): actively thinking (RUNNING)
    fs.writeFileSync(
      path.join(logsB, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(now - 5000).toISOString(),
          content: '<USER_REQUEST>Work on beta</USER_REQUEST>\nActive Document: d:\\ws\\project-beta\\app.js'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          created_at: new Date(now - 1000).toISOString(),
          model: 'gemini-4-neon-xhigh',
          input_tokens: 2000,
          cache_read_tokens: 8000,
          output_tokens: 50,
          content: 'Thinking beta...'
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const engine = new TranscriptEngine({
      appDataDir: root,
      workspaceFolders: ['d:\\ws\\project-alpha'],
      matchWorkspaceFirst: true
    });
    engine.refresh(true);

    // Default local snapshot for Window 1 (project-alpha) without background aggregation -> idle
    const localSnap = engine.getSnapshot('', now);
    assert.equal(localSnap.active.id, convA);
    assert.equal(localSnap.pose, 'idle');

    // Overlay snapshot for Window 1 WITH background thinking aggregation -> pose elevates to eat + reports backgroundThinking
    const aggSnap = engine.getSnapshot('', now, {
      workspaceFoldersOverride: ['d:\\ws\\project-alpha'],
      aggregateBackgroundThinking: true
    });
    assert.equal(aggSnap.active.id, convA);
    assert.equal(aggSnap.pose, 'eat');
    assert.equal(aggSnap.backgroundThinking.convId, convB);
    assert.equal(aggSnap.backgroundThinking.projectName, 'project-beta');

    // Focus switches to Window 2 (project-beta) via workspaceFoldersOverride -> active becomes convB directly!
    const win2Snap = engine.getSnapshot('', now, {
      workspaceFoldersOverride: ['d:\\ws\\project-beta'],
      aggregateBackgroundThinking: true
    });
    assert.equal(win2Snap.active.id, convB);
    assert.equal(win2Snap.active.projectName, 'project-beta');
    assert.equal(win2Snap.pose, 'eat');
    assert.equal(win2Snap.backgroundThinking, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native/neko_overlay.ps1 has UTF-8 BOM so Windows PowerShell 5.1 parses Chinese/Unicode cleanly on CP936', () => {
  const psPath = path.resolve(__dirname, '..', 'native', 'neko_overlay.ps1');
  const buf = fs.readFileSync(psPath);
  assert.ok(buf.length >= 3);
  assert.equal(buf[0], 0xef, 'Expected UTF-8 BOM byte 0 (0xEF)');
  assert.equal(buf[1], 0xbb, 'Expected UTF-8 BOM byte 1 (0xBB)');
  assert.equal(buf[2], 0xbf, 'Expected UTF-8 BOM byte 2 (0xBF)');
});
