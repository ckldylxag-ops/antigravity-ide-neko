'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_CANDIDATES = ['antigravity', 'antigravity-ide', 'antigravity-cli'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENDER_UUID_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![/a-z0-9_-])/i;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function isDirectory(p) {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function formatLocalDateKey(ms) {
  const d = new Date(ms || Date.now());
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function computeMedian(values) {
  const nums = (values || []).filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (nums.length === 0) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : Math.round((nums[mid - 1] + nums[mid]) / 2);
}

function normalizePathKey(p) {
  if (!p || typeof p !== 'string') return '';
  let s = p.trim().replace(/^["']+|["']+$/g, '');
  if (!s) return '';
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32' || /^[a-zA-Z]:\//.test(s)) {
    s = s.toLowerCase();
  }
  return s;
}

function cleanTranscriptArgString(val) {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function estimateRawUtf8Bytes(text) {
  if (!text || typeof text !== 'string') return 0;
  let total = Buffer.byteLength(text, 'utf8');
  const truncMatch = /<truncated\s+(\d+)\s+bytes>/i.exec(text);
  if (truncMatch) {
    total += parseInt(truncMatch[1], 10) || 0;
  }
  return total;
}

function estimateToolArgsBytes(args) {
  if (!args || typeof args !== 'object') return 0;
  let total = 0;
  for (const v of Object.values(args)) {
    if (typeof v === 'string') {
      total += estimateRawUtf8Bytes(cleanTranscriptArgString(v));
    } else if (v !== null && v !== undefined) {
      total += Buffer.byteLength(String(v), 'utf8');
    }
  }
  return total;
}

function cleanUserPrompt(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  const text = reqMatch ? reqMatch[1] : raw;
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractWorkspaceHintsFromText(content) {
  if (!content || typeof content !== 'string') return [];
  const hints = [];
  const activeMatch = /Active Document:\s*([^\r\n(]+)/i.exec(content);
  if (activeMatch) hints.push(activeMatch[1].trim());
  const openRe = /^-\s+([a-zA-Z]:\\[^\r\n(]+|\/[^\r\n(]+)/gm;
  let m;
  while ((m = openRe.exec(content)) !== null) {
    hints.push(m[1].trim());
    if (hints.length >= 6) break;
  }
  return hints;
}

function extractPathsFromToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  const results = [];
  const pathKeys = ['Path', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'Cwd', 'path', 'cwd'];
  for (const tc of toolCalls) {
    const args = tc && typeof tc.args === 'object' && tc.args ? tc.args : null;
    if (!args) continue;
    for (const key of pathKeys) {
      if (typeof args[key] === 'string' && args[key].length > 2) {
        results.push(cleanTranscriptArgString(args[key]));
      }
    }
  }
  return results;
}

function extractToolFilePath(args) {
  if (!args || typeof args !== 'object') return '';
  const keys = ['Path', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'SearchPath', 'path'];
  for (const k of keys) {
    if (typeof args[k] === 'string' && args[k].trim()) {
      return cleanTranscriptArgString(args[k]).replace(/\\/g, '/');
    }
  }
  return '';
}

function extractSkillFromPath(normPath) {
  if (!normPath) return null;
  const m = /\/skills\/([^/]+)\/(.+)$/i.exec(normPath);
  if (!m) return null;
  return { skillName: m[1], relFile: m[2] };
}

function classifyToolCategory(toolName) {
  const n = String(toolName || '').toLowerCase();
  if (
    n === 'read_file' || n === 'view_file' || n === 'view_file_outline' || n === 'view_code_item' ||
    n === 'list_dir' || n === 'find_by_name' || n === 'grep_search' || n === 'search_web' || n === 'read_url_content'
  ) {
    return 'file_reads_search';
  }
  if (
    n === 'write_file' || n === 'edit_file' || n === 'write_to_file' ||
    n === 'replace_file_content' || n === 'multi_replace_file_content' || n === 'delete_file'
  ) {
    return 'code_edits_writes';
  }
  if (
    n === 'run_command' || n === 'manage_task' || n === 'command_status' || n === 'send_command_input' || n === 'schedule'
  ) {
    return 'terminal_tasks';
  }
  return 'subagents_mcp';
}

function formatToolStepTarget(toolName, args) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  const filePath = extractToolFilePath(safeArgs);
  if (filePath) {
    const parts = filePath.split('/').filter(Boolean);
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[0] || filePath;
  }
  const cmd = cleanTranscriptArgString(safeArgs.CommandLine || safeArgs.command || safeArgs.toolSummary || '');
  if (cmd) return cmd.slice(0, 70);
  const query = cleanTranscriptArgString(safeArgs.Query || safeArgs.query || '');
  if (query) return query.slice(0, 70);
  const role = cleanTranscriptArgString(safeArgs.Role || safeArgs.TypeName || '');
  if (role) return role.slice(0, 50);
  return toolName;
}

function formatModelLabel(rawModel) {
  if (!rawModel || typeof rawModel !== 'string') return '';
  const m = rawModel.trim();
  if (!m) return '';
  const lower = m.toLowerCase();

  const known = {
    'gemini-4-neon-xhigh': 'Gemini 4 Neon (XHigh)',
    'gemini-4-neon-high': 'Gemini 4 Neon (High)',
    'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
    'gemini-4-neon-low': 'Gemini 4 Neon (Low)',
    'gemini-4-neon': 'Gemini 4 Neon',
    'gemini-4-carbon-xhigh': 'Gemini 4 Carbon (XHigh)',
    'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
    'gemini-4-carbon-medium': 'Gemini 4 Carbon (Medium)',
    'gemini-4-carbon-low': 'Gemini 4 Carbon (Low)',
    'gemini-4-carbon': 'Gemini 4 Carbon',
    'gemini-4-hydrogen-xhigh': 'Gemini 4 Hydrogen (XHigh)',
    'gemini-4-hydrogen-high': 'Gemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-medium': 'Gemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
    'gemini-4-hydrogen': 'Gemini 4 Hydrogen'
  };
  if (known[lower]) return known[lower];

  // Clean general slug -> title case
  return m
    .replace(/^models\//i, '')
    .replace(/_/g, '-')
    .split('-')
    .map((part) => {
      const p = part.toLowerCase();
      if (p === 'xhigh') return '(XHigh)';
      if (p === 'gpt') return 'GPT';
      if (p === 'pro' || p === 'flash' || p === 'lite' || p === 'high' || p === 'low' || p === 'medium') {
        return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
      }
      if (/^\d+(\.\d+)?$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function inferDefaultContextWindow(rawModel, overrideWindow = 0) {
  if (overrideWindow && overrideWindow > 0) return overrideWindow;
  const lower = String(rawModel || '').toLowerCase();
  if (!lower) return 1000000;
  if (lower.includes('claude')) return 200000;
  if (lower.includes('gpt-4o') || lower.includes('o1') || lower.includes('o3')) return 128000;
  if (lower.includes('gpt-5')) return 256000;
  if (lower.includes('gemini')) return 1000000;
  return 200000;
}

function parseBoolArg(val) {
  if (typeof val === 'boolean') return val;
  return cleanTranscriptArgString(String(val ?? '')).toLowerCase() === 'true';
}

function hasRequestFeedbackTrue(meta) {
  if (!meta) return false;
  if (typeof meta === 'object') {
    return parseBoolArg(meta.RequestFeedback);
  }
  const raw = String(meta);
  const cleaned = cleanTranscriptArgString(raw);
  return /["\\]*RequestFeedback["\\]*\s*[:=]\s*true\b/i.test(cleaned) ||
    /["\\]*RequestFeedback["\\]*\s*[:=]\s*true\b/i.test(raw);
}

function isExplicitWaitStatus(status) {
  const s = String(status || '').trim().toUpperCase();
  if (!s) return false;
  return /WAIT|PENDING_CONFIRM|PENDING_APPROV|AWAITING_USER|NEEDS_CONFIRM/.test(s);
}

const SLOW_SIBLING_TOOLS = new Set([
  'search_web',
  'read_url_content',
  'invoke_subagent',
  'run_workflow',
  'image-generator',
  'browser'
]);
const globalPresetFileCache = new Map();

function isTurboPermissionPreset(preset) {
  const s = String(preset || '').trim().toUpperCase();
  if (!s) return false;
  return s.includes('TURBO') || s === 'ALWAYS_PROCEED' || s === 'ALWAYS-PROCEED' || s.includes('AUTO_EXECUTION_EAGER');
}

function readPermissionPresetFromJsonFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return '';
  } catch {
    globalPresetFileCache.delete(filePath);
    return '';
  }
  const cached = globalPresetFileCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.preset;
  }
  let preset = '';
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const us = parsed && typeof parsed.userSettings === 'object' && parsed.userSettings ? parsed.userSettings : {};
    const candidates = [
      us.permissionPreset,
      us.toolPermission,
      us.autoExecutionPolicy,
      parsed?.permissionPreset,
      parsed?.toolPermission,
      parsed?.autoExecutionPolicy
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) {
        preset = c.trim().toUpperCase();
        break;
      }
    }
  } catch {
    preset = '';
  }
  globalPresetFileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, preset });
  return preset;
}

function readGlobalPermissionPreset(appDataDir) {
  if (!appDataDir) return '';
  const localSettings = path.join(appDataDir, 'settings.json');
  const localPreset = readPermissionPresetFromJsonFile(localSettings);
  if (localPreset) return localPreset;

  const siblingConfig = path.join(path.dirname(appDataDir), 'config', 'config.json');
  return readPermissionPresetFromJsonFile(siblingConfig);
}

function classifyToolCallsWait(toolCalls, options = {}) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return { kind: '', label: '', delayMs: 0, toolName: '', isExplicit: false };
  }
  const isTurbo = isTurboPermissionPreset(options.permissionPreset);
  let hasSlowSibling = false;
  for (const tc of toolCalls) {
    const name = tc && typeof tc.name === 'string' ? tc.name.trim() : '';
    if (SLOW_SIBLING_TOOLS.has(name)) {
      hasSlowSibling = true;
      break;
    }
  }
  const slowSiblingBufferMs = hasSlowSibling ? 6000 : 0;

  let hasPermissionTool = false;
  let minPermissionDelayMs = Infinity;
  let permissionToolName = '';
  let permissionKind = 'permission';
  let permissionLabel = '权限/操作待确认';

  const recordCandidate = (kind, label, delayMs, toolName) => {
    hasPermissionTool = true;
    if (!permissionToolName || delayMs < minPermissionDelayMs) {
      minPermissionDelayMs = delayMs;
      permissionToolName = toolName;
      permissionKind = kind;
      permissionLabel = label;
    }
  };

  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue;
    const name = typeof tc.name === 'string' ? tc.name.trim() : '';
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};

    if (
      name === 'ask_question' ||
      name === 'ask_user' ||
      name === 'ask_followup_question' ||
      name === 'ask_user_question'
    ) {
      return { kind: 'question', label: '提问等待主人回答', delayMs: 0, toolName: name, isExplicit: true };
    }
    if (name === 'ask_custom_permission' || name.includes('permission')) {
      return { kind: 'permission', label: '权限请求待确认', delayMs: 0, toolName: name, isExplicit: true };
    }
    if (name === 'notify_user' && parseBoolArg(args.BlockedOnUser)) {
      return { kind: 'review', label: '等待主人回复/确认', delayMs: 0, toolName: name, isExplicit: true };
    }
    if (
      name === 'write_file' || name === 'edit_file' || name === 'write_to_file' ||
      name === 'replace_file_content' || name === 'multi_replace_file_content'
    ) {
      if (hasRequestFeedbackTrue(args.ArtifactMetadata)) {
        return { kind: 'review', label: '方案审查待确认', delayMs: 0, toolName: name, isExplicit: true };
      }
    }

    // In Turbo mode, terminal commands and file operations auto-execute without prompting.
    if (isTurbo) continue;

    if (name === 'run_command') {
      const rawWait = parseInt(String(args.WaitMsBeforeAsync ?? '').replace(/^["'\s]+|["'\s]+$/g, ''), 10);
      const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(Math.max(rawWait, 500), 15000) : 3500;
      const bypass = parseBoolArg(args.BypassSandbox);
      const baseDelay = bypass ? 1500 : Math.max(4000, waitMs + 2500);
      recordCandidate('command', '终端命令待确认', baseDelay + slowSiblingBufferMs, name);
      continue;
    }
    if (
      name === 'write_file' || name === 'edit_file' || name === 'write_to_file' ||
      name === 'replace_file_content' || name === 'multi_replace_file_content' || name === 'delete_file'
    ) {
      recordCandidate('permission', '文件操作待确认', 2500 + slowSiblingBufferMs, name);
      continue;
    }
    if (name === 'read_file' || name === 'view_file' || name === 'list_dir') {
      recordCandidate('permission', '文件操作待确认', 4500 + slowSiblingBufferMs, name);
    }
  }

  return hasPermissionTool
    ? {
        kind: permissionKind,
        label: permissionLabel,
        delayMs: minPermissionDelayMs,
        toolName: permissionToolName,
        isExplicit: false
      }
    : { kind: '', label: '', delayMs: 0, toolName: '', isExplicit: false };
}

function getEntryWaitAnchorMs(entry) {
  if (!entry) return 0;
  if (entry.pendingWaitAnchorMs > 0) return entry.pendingWaitAnchorMs;
  return Math.max(entry.mtimeMs || 0, entry.lastStepMs || 0, entry.lastActiveMs || 0);
}

function isEntryWaitEligible(entry) {
  if (!entry || entry.lastStepStatus === 'CANCELED') return false;
  if (!entry.lastStepWaitKind) return false;
  if (isTurboPermissionPreset(entry.permissionPreset) && !entry.lastStepWaitIsExplicit) return false;
  if (entry.lastStepType === 'PLANNER_RESPONSE' && entry.lastStepHasToolCalls) return true;
  if (
    entry.lastStepType === 'GENERIC' &&
    entry.lastStepHasToolCalls &&
    Array.isArray(entry.pendingToolCalls) &&
    entry.pendingToolCalls.length > 0
  ) {
    return true;
  }
  if (entry.lastStepType === 'GENERIC' && isExplicitWaitStatus(entry.lastStepStatus)) return true;
  return false;
}

function getEntryWaitState(entry, nowMs = Date.now()) {
  if (!isEntryWaitEligible(entry)) return null;
  const kind = entry.lastStepWaitKind || '';
  const lastAct = getEntryWaitAnchorMs(entry);
  if (!lastAct) return null;
  const elapsed = nowMs - lastAct;
  if (elapsed > 12 * 60 * 60 * 1000) return null;
  const delayMs = typeof entry.lastStepWaitDelayMs === 'number' ? entry.lastStepWaitDelayMs : 0;
  if (elapsed < delayMs) return null;
  const stepIndex = entry.pendingPlannerStepIndex >= 0
    ? entry.pendingPlannerStepIndex
    : (entry.lastParsedStepIndex >= 0 ? entry.lastParsedStepIndex : entry.stepCount);
  return {
    kind,
    label: entry.lastStepWaitLabel || '请求主人确认',
    toolName: entry.lastStepWaitToolName || '',
    stepIndex,
    elapsedMs: elapsed
  };
}

function getEntryPendingWaitRemainingMs(entry, nowMs = Date.now()) {
  if (!isEntryWaitEligible(entry)) return null;
  const lastAct = getEntryWaitAnchorMs(entry);
  if (!lastAct) return null;
  const elapsed = nowMs - lastAct;
  if (elapsed > 12 * 60 * 60 * 1000) return null;
  const delayMs = typeof entry.lastStepWaitDelayMs === 'number' ? entry.lastStepWaitDelayMs : 0;
  if (elapsed >= delayMs) return null;
  return Math.max(20, delayMs - elapsed);
}

function isEntryThinking(entry, nowMs = Date.now()) {
  if (!entry || entry.lastStepStatus === 'CANCELED') return false;
  if (getEntryWaitState(entry, nowMs)) return false;
  const lastAct = Math.max(entry.mtimeMs || 0, entry.lastStepMs || 0, entry.lastActiveMs || 0);
  if (!lastAct || nowMs - lastAct > 180000) return false;
  if (entry.lastStepStatus === 'RUNNING') return true;
  if (
    entry.lastStepType === 'USER_INPUT' ||
    entry.lastStepType === 'GENERIC' ||
    entry.lastStepType === 'SYSTEM_MESSAGE'
  ) {
    return true;
  }
  if (entry.lastStepType === 'PLANNER_RESPONSE' && entry.lastStepHasToolCalls) return true;
  return false;
}

function decodePbtxtString(escaped) {
  if (!escaped) return '';
  const bytes = [];
  let i = 0;
  while (i < escaped.length) {
    if (escaped[i] === '\\' && i + 1 < escaped.length) {
      const next = escaped[i + 1];
      if (next >= '0' && next <= '7') {
        let oct = next;
        let step = 2;
        if (i + 2 < escaped.length && escaped[i + 2] >= '0' && escaped[i + 2] <= '7') {
          oct += escaped[i + 2];
          step += 1;
          if (i + 3 < escaped.length && escaped[i + 3] >= '0' && escaped[i + 3] <= '7') {
            oct += escaped[i + 3];
            step += 1;
          }
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i += step;
        continue;
      }
      if (next === 'n') bytes.push(10);
      else if (next === 'r') bytes.push(13);
      else if (next === 't') bytes.push(9);
      else if (next === '"' || next === '\'' || next === '\\') bytes.push(next.charCodeAt(0));
      else bytes.push(...Buffer.from(next, 'utf8'));
      i += 2;
      continue;
    }
    const cp = escaped.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    bytes.push(...Buffer.from(ch, 'utf8'));
    i += ch.length;
  }
  return Buffer.from(bytes).toString('utf8').trim();
}

function readAnnotationMeta(appDataDir, convId) {
  const pbPath = path.join(appDataDir, 'annotations', `${convId}.pbtxt`);
  let stat;
  try {
    stat = fs.statSync(pbPath);
    if (!stat.isFile()) return { title: '', archived: false, permissionPreset: '', mtimeMs: 0, size: -1 };
  } catch {
    return { title: '', archived: false, permissionPreset: '', mtimeMs: 0, size: -1 };
  }
  try {
    const raw = fs.readFileSync(pbPath, 'utf8');
    const m = /\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
    const title = m ? decodePbtxtString(m[1]) : '';
    const archived = /\barchived\s*:\s*true\b/i.test(raw);
    const presetMatch = /\bpermission_preset\s*:\s*([A-Z0-9_-]+)/i.exec(raw);
    const permissionPreset = presetMatch ? presetMatch[1].trim().toUpperCase() : '';
    return { title, archived, permissionPreset, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return { title: '', archived: false, permissionPreset: '', mtimeMs: 0, size: -1 };
  }
}

function recomputePendingToolsWaitSpec(entry) {
  if (!entry || !Array.isArray(entry.pendingToolCalls) || entry.pendingToolCalls.length === 0) return;
  const waitSpec = classifyToolCallsWait(
    entry.pendingToolCalls.map((item) => item.tc),
    { permissionPreset: entry.permissionPreset }
  );
  if (isExplicitWaitStatus(entry.lastStepStatus)) {
    waitSpec.delayMs = 0;
    waitSpec.isExplicit = true;
    if (!waitSpec.kind) {
      waitSpec.kind = 'permission';
      waitSpec.label = '权限/操作待确认';
      waitSpec.toolName = entry.pendingToolCalls[0]?.tc?.name || '';
    }
  }
  entry.lastStepWaitKind = waitSpec.kind;
  entry.lastStepWaitLabel = waitSpec.label;
  entry.lastStepWaitDelayMs = waitSpec.delayMs;
  entry.lastStepWaitToolName = waitSpec.toolName;
  entry.lastStepWaitIsExplicit = Boolean(waitSpec.isExplicit);
}

function syncEntryAnnotationMeta(entry) {
  if (!entry || !entry.appDataDir) return false;
  let changed = false;
  const pbPath = path.join(entry.appDataDir, 'annotations', `${entry.id}.pbtxt`);
  let stat = null;
  try {
    const st = fs.statSync(pbPath);
    if (st.isFile()) stat = st;
  } catch {}

  if (stat) {
    if (stat.mtimeMs !== entry.annotationMtimeMs || stat.size !== entry.annotationSize) {
      const ann = readAnnotationMeta(entry.appDataDir, entry.id);
      if (ann.title && ann.title !== entry.title) {
        entry.title = ann.title;
        changed = true;
      }
      if (ann.archived !== entry.archived) {
        entry.archived = ann.archived;
        changed = true;
      }
      if (ann.permissionPreset !== entry.annotationPermissionPreset) {
        entry.annotationPermissionPreset = ann.permissionPreset;
        changed = true;
      }
      entry.annotationMtimeMs = ann.mtimeMs;
      entry.annotationSize = ann.size;
    }
  } else if (entry.annotationMtimeMs !== 0 || entry.annotationPermissionPreset) {
    entry.annotationMtimeMs = 0;
    entry.annotationSize = -1;
    entry.annotationPermissionPreset = '';
    changed = true;
  }

  const effectivePreset = entry.annotationPermissionPreset || readGlobalPermissionPreset(entry.appDataDir);
  if (effectivePreset !== entry.permissionPreset) {
    entry.permissionPreset = effectivePreset;
    recomputePendingToolsWaitSpec(entry);
    changed = true;
  }
  return changed;
}

function createEmptyEntry(convId, transcriptPath, appDataDir) {
  return {
    id: convId,
    transcriptPath,
    appDataDir,
    mtimeMs: 0,
    size: 0,
    parsedBytes: 0,
    lastLineOffset: 0,
    lastParsedStepIndex: -1,
    stepCount: 0,
    promptCount: 0,
    compactCount: 0,
    lastCompactMs: 0,
    compactTriggerTokens: [],
    currentTokens: 0,
    lastPlannerTokens: 0,
    baseContextTokens: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalOutputTokens: 0,
    totalTokens: 0,
    lastPlannerStepTok: null,
    lastPlannerStepDateKey: '',
    lastStepTimestampMs: 0,
    speedSamples: [],
    dailyUsage: {},
    recentEvents: [],
    turnStartTokens: 0,
    turnStartOutputTokens: 0,
    turnStartInputTokens: 0,
    turnStartCacheTokens: 0,
    turnStartStepCount: 0,
    turnStartMs: 0,
    lastCompletedTurn: null,
    lastActiveIso: '',
    lastActiveMs: 0,
    lastStepMs: 0,
    lastModelResponseMs: 0,
    lastStepType: '',
    lastStepStatus: '',
    lastStepHasToolCalls: false,
    lastStepIsCompletedReply: false,
    lastStepWaitKind: '',
    lastStepWaitLabel: '',
    lastStepWaitDelayMs: 0,
    lastStepWaitToolName: '',
    lastStepWaitIsExplicit: false,
    pendingPlannerStepIndex: -1,
    pendingToolCalls: [],
    completedGenericSteps: new Set(),
    pendingWaitAnchorMs: 0,
    permissionPreset: '',
    annotationPermissionPreset: '',
    annotationMtimeMs: 0,
    annotationSize: -1,
    isSubagent: false,
    title: '',
    archived: false,
    firstPrompt: '',
    lastPrompt: '',
    modelRaw: '',
    modelLabel: '',
    workspacePaths: []
  };
}

function ensureDailyBucket(entry, dateKey) {
  if (!dateKey) return null;
  if (!entry.dailyUsage[dateKey]) {
    entry.dailyUsage[dateKey] = {
      inTok: 0,
      cacheTok: 0,
      outTok: 0,
      rounds: 0,
      steps: 0,
      models: {}
    };
  }
  return entry.dailyUsage[dateKey];
}

function recordWorkspaceHints(entry, paths) {
  if (!Array.isArray(paths) || paths.length === 0) return;
  for (const raw of paths) {
    const norm = normalizePathKey(raw);
    if (!norm || norm.includes('/.gemini/')) continue;
    const existingIdx = entry.workspacePaths.indexOf(norm);
    if (existingIdx >= 0) {
      entry.workspacePaths.splice(existingIdx, 1);
    }
    entry.workspacePaths.push(norm);
    if (entry.workspacePaths.length > 64) entry.workspacePaths.shift();
  }
}

function processTranscriptLine(entry, line, isFirstLine, fallbackMtimeMs = 0) {
  if (!line || line.length < 2) return;

  const hasUser = line.includes('"type":"USER_INPUT"');
  const hasPlanner = line.includes('"type":"PLANNER_RESPONSE"');
  const hasCheckpoint = line.includes('"type":"CHECKPOINT"');
  const hasSystem = line.includes('"type":"SYSTEM_MESSAGE"');
  const hasGeneric = !hasUser && !hasPlanner && !hasCheckpoint && !hasSystem && line.includes('"type":"GENERIC"');
  const hasError = !hasUser && !hasPlanner && !hasCheckpoint && !hasSystem && !hasGeneric && line.includes('"type":"ERROR_MESSAGE"');

  const fastStepMatch = /"step_index"\s*:\s*(\d+)/.exec(line);
  const fastStepIdx = fastStepMatch ? parseInt(fastStepMatch[1], 10) : -1;
  if (Number.isFinite(fastStepIdx) && fastStepIdx >= 0 && fastStepIdx + 1 > entry.stepCount) {
    entry.stepCount = fastStepIdx + 1;
  }

  const clearPendingWait = () => {
    entry.lastStepHasToolCalls = false;
    entry.lastStepWaitKind = '';
    entry.lastStepWaitLabel = '';
    entry.lastStepWaitDelayMs = 0;
    entry.lastStepWaitToolName = '';
    entry.lastStepWaitIsExplicit = false;
    entry.pendingPlannerStepIndex = -1;
    entry.pendingToolCalls = [];
    entry.completedGenericSteps = new Set();
    entry.pendingWaitAnchorMs = 0;
  };

  if (hasGeneric) {
    entry.lastStepType = 'GENERIC';
    const statusMatch = /"status"\s*:\s*"([^"]+)"/.exec(line);
    const genericStatus = statusMatch ? statusMatch[1].trim().toUpperCase() : 'DONE';
    entry.lastStepStatus = genericStatus;
    entry.lastStepIsCompletedReply = false;

    const tsMatch = /"created_at"\s*:\s*"([^"]+)"/.exec(line);
    let genericTsMs = 0;
    if (tsMatch) {
      const tsMs = Date.parse(tsMatch[1]);
      if (tsMs > 0) {
        genericTsMs = tsMs;
        entry.lastStepTimestampMs = tsMs;
        entry.lastStepMs = Math.max(entry.lastStepMs || 0, tsMs);
        if (tsMs >= entry.lastActiveMs) {
          entry.lastActiveIso = tsMatch[1];
          entry.lastActiveMs = tsMs;
        }
      }
    }

    if (isExplicitWaitStatus(genericStatus)) {
      if (!entry.lastStepWaitKind) {
        entry.lastStepWaitKind = 'permission';
        entry.lastStepWaitLabel = '权限/操作待确认';
      }
      entry.lastStepWaitDelayMs = 0;
      entry.lastStepWaitIsExplicit = true;
      if (!entry.pendingWaitAnchorMs) {
        entry.pendingWaitAnchorMs = Math.max(fallbackMtimeMs || 0, genericTsMs || 0, entry.lastActiveMs || 0);
      }
    } else if (genericStatus === 'RUNNING') {
      // Tool is actively running; preserve pending tool calls and anchor until completion.
    } else if (Array.isArray(entry.pendingToolCalls) && entry.pendingToolCalls.length > 0) {
      const isDuplicateGeneric = fastStepIdx >= 0 && entry.completedGenericSteps.has(fastStepIdx);
      if (!isDuplicateGeneric) {
        if (fastStepIdx >= 0) entry.completedGenericSteps.add(fastStepIdx);
        const targetToolIdx =
          entry.pendingPlannerStepIndex >= 0 && fastStepIdx >= 0
            ? fastStepIdx - entry.pendingPlannerStepIndex - 1
            : -1;
        const matchPos = targetToolIdx >= 0
          ? entry.pendingToolCalls.findIndex((item) => item.index === targetToolIdx)
          : -1;
        if (matchPos >= 0) {
          entry.pendingToolCalls.splice(matchPos, 1);
        } else {
          entry.pendingToolCalls.shift();
        }
      }

      if (entry.pendingToolCalls.length > 0) {
        const waitSpec = classifyToolCallsWait(
          entry.pendingToolCalls.map((item) => item.tc),
          { permissionPreset: entry.permissionPreset }
        );
        entry.lastStepHasToolCalls = true;
        entry.lastStepWaitKind = waitSpec.kind;
        entry.lastStepWaitLabel = waitSpec.label;
        entry.lastStepWaitDelayMs = waitSpec.delayMs;
        entry.lastStepWaitToolName = waitSpec.toolName;
        entry.lastStepWaitIsExplicit = Boolean(waitSpec.isExplicit);
      } else {
        clearPendingWait();
      }
    } else {
      clearPendingWait();
    }
    return;
  }

  if (hasError) {
    entry.lastStepType = 'ERROR_MESSAGE';
    entry.lastStepStatus = 'ERROR';
    entry.lastStepIsCompletedReply = false;
    clearPendingWait();
    return;
  }

  if (!hasUser && !hasPlanner && !hasCheckpoint && !hasSystem && !isFirstLine) {
    return;
  }

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }

  const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : -1;
  if (stepIdx >= 0 && stepIdx + 1 > entry.stepCount) {
    entry.stepCount = stepIdx + 1;
  }
  const isRepeatStep = stepIdx >= 0 && stepIdx === entry.lastParsedStepIndex;
  const createdAt = typeof obj.created_at === 'string' ? obj.created_at : '';
  const createdMs = createdAt ? Date.parse(createdAt) : 0;
  const type = obj.type || '';
  const content = typeof obj.content === 'string' ? obj.content : '';

  if (
    !entry.isSubagent &&
    entry.promptCount === 0 &&
    (type === 'SYSTEM_MESSAGE' || (isFirstLine && content.startsWith('The following is a <SYSTEM_MESSAGE>')))
  ) {
    if (SENDER_UUID_RE.test(content)) {
      entry.isSubagent = true;
    }
  }

  if (type === 'USER_INPUT') {
    recordWorkspaceHints(entry, extractWorkspaceHintsFromText(content));
    const clean = cleanUserPrompt(content);
    if (createdAt && createdMs >= entry.lastActiveMs) {
      entry.lastActiveIso = createdAt;
      entry.lastActiveMs = createdMs;
    }
    if (createdMs > 0) {
      entry.lastStepTimestampMs = createdMs;
      entry.lastStepMs = Math.max(entry.lastStepMs || 0, createdMs);
    }
    entry.lastStepType = 'USER_INPUT';
    entry.lastStepStatus = typeof obj.status === 'string' ? obj.status : 'DONE';
    entry.lastStepIsCompletedReply = false;
    clearPendingWait();

    if (clean && !isRepeatStep) {
      if (stepIdx >= 0) entry.lastParsedStepIndex = stepIdx;
      entry.promptCount += 1;
      if (!entry.firstPrompt) entry.firstPrompt = clean.slice(0, 300);
      entry.lastPrompt = clean.slice(0, 300);
      entry.turnStartTokens = entry.totalTokens;
      entry.turnStartInputTokens = entry.totalInputTokens;
      entry.turnStartCacheTokens = entry.totalCacheReadTokens;
      entry.turnStartOutputTokens = entry.totalOutputTokens;
      entry.turnStartStepCount = entry.stepCount;
      entry.turnStartMs = createdMs || Date.now();
      const uDayKey = formatLocalDateKey(createdMs || entry.lastActiveMs || fallbackMtimeMs);
      const uBucket = ensureDailyBucket(entry, uDayKey);
      if (uBucket) uBucket.rounds += 1;
    }
    return;
  }

  if (type === 'PLANNER_RESPONSE') {
    const prevStepTs = entry.lastStepTimestampMs || 0;
    if (createdAt && createdMs >= entry.lastActiveMs) {
      entry.lastActiveIso = createdAt;
      entry.lastActiveMs = createdMs;
    }
    if (typeof obj.model === 'string' && obj.model.trim()) {
      entry.modelRaw = obj.model.trim();
      entry.modelLabel = formatModelLabel(entry.modelRaw);
    }

    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    const hasTools = toolCalls.length > 0;
    if (hasTools) {
      recordWorkspaceHints(entry, extractPathsFromToolCalls(toolCalls));
    }

    const stepStatus = typeof obj.status === 'string' ? obj.status : 'DONE';
    if (hasTools) {
      if (stepIdx < 0 || entry.pendingPlannerStepIndex !== stepIdx) {
        entry.pendingPlannerStepIndex = stepIdx;
        entry.pendingToolCalls = toolCalls.map((tc, idx) => ({ index: idx, tc }));
        entry.completedGenericSteps = new Set();
        entry.pendingWaitAnchorMs = Math.max(fallbackMtimeMs || 0, createdMs || 0, entry.lastActiveMs || 0);
      } else if (entry.completedGenericSteps.size === 0) {
        entry.pendingToolCalls = toolCalls.map((tc, idx) => ({ index: idx, tc }));
        if (!entry.pendingWaitAnchorMs) {
          entry.pendingWaitAnchorMs = Math.max(fallbackMtimeMs || 0, createdMs || 0, entry.lastActiveMs || 0);
        }
      }
    } else {
      entry.pendingPlannerStepIndex = -1;
      entry.pendingToolCalls = [];
      entry.completedGenericSteps = new Set();
      entry.pendingWaitAnchorMs = 0;
    }

    const activeTools = hasTools ? entry.pendingToolCalls.map((item) => item.tc) : [];
    const waitSpec = activeTools.length > 0
      ? classifyToolCallsWait(activeTools, { permissionPreset: entry.permissionPreset })
      : { kind: '', label: '', delayMs: 0, toolName: '', isExplicit: false };
    if (hasTools && isExplicitWaitStatus(stepStatus)) {
      waitSpec.delayMs = 0;
      waitSpec.isExplicit = true;
      if (!waitSpec.kind) {
        waitSpec.kind = 'permission';
        waitSpec.label = '权限/操作待确认';
        waitSpec.toolName = toolCalls[0]?.name || '';
      }
    }

    entry.lastStepType = 'PLANNER_RESPONSE';
    entry.lastStepStatus = stepStatus;
    entry.lastStepHasToolCalls = hasTools;
    entry.lastStepWaitKind = waitSpec.kind;
    entry.lastStepWaitLabel = waitSpec.label;
    entry.lastStepWaitDelayMs = waitSpec.delayMs;
    entry.lastStepWaitToolName = waitSpec.toolName;
    entry.lastStepWaitIsExplicit = Boolean(waitSpec.isExplicit);

    if (createdMs > 0) {
      entry.lastStepMs = Math.max(entry.lastStepMs || 0, createdMs);
    }

    const inTok = typeof obj.input_tokens === 'number' && obj.input_tokens > 0 ? obj.input_tokens : 0;
    const cacheTok = typeof obj.cache_read_tokens === 'number' && obj.cache_read_tokens > 0 ? obj.cache_read_tokens : 0;
    const outTok = typeof obj.output_tokens === 'number' && obj.output_tokens > 0 ? obj.output_tokens : 0;
    const ctxTok = inTok + cacheTok;

    if (ctxTok > 0) {
      if (!entry.baseContextTokens) {
        const firstPromptTok = entry.firstPrompt ? Math.round(entry.firstPrompt.length / 4) : 0;
        entry.baseContextTokens = Math.max(4000, ctxTok - firstPromptTok);
      }
      entry.lastPlannerTokens = ctxTok;
      entry.currentTokens = ctxTok;
    }

    const prevTok = (isRepeatStep && entry.lastPlannerStepTok)
      ? entry.lastPlannerStepTok
      : { inTok: 0, cacheTok: 0, outTok: 0 };
    const effInTok = inTok > 0 ? inTok : prevTok.inTok;
    const effCacheTok = cacheTok > 0 ? cacheTok : prevTok.cacheTok;
    const effOutTok = outTok > 0 ? outTok : prevTok.outTok;
    const deltaIn = effInTok - prevTok.inTok;
    const deltaCache = effCacheTok - prevTok.cacheTok;
    const deltaOut = effOutTok - prevTok.outTok;

    const rawDateKey = formatLocalDateKey(createdMs || entry.lastActiveMs || fallbackMtimeMs);
    const hasPrevStepTok = Boolean(
      isRepeatStep && entry.lastPlannerStepTok &&
      (entry.lastPlannerStepTok.inTok > 0 || entry.lastPlannerStepTok.cacheTok > 0 || entry.lastPlannerStepTok.outTok > 0)
    );
    const stepDateKey = (hasPrevStepTok && entry.lastPlannerStepDateKey) ? entry.lastPlannerStepDateKey : rawDateKey;
    const dBucket = ensureDailyBucket(entry, stepDateKey);

    if (dBucket && !isRepeatStep) {
      dBucket.steps += 1;
    }

    if (deltaIn !== 0 || deltaCache !== 0 || deltaOut !== 0) {
      entry.totalInputTokens = Math.max(0, entry.totalInputTokens + deltaIn);
      entry.totalCacheReadTokens = Math.max(0, entry.totalCacheReadTokens + deltaCache);
      entry.totalOutputTokens = Math.max(0, entry.totalOutputTokens + deltaOut);
      entry.totalTokens = entry.totalInputTokens + entry.totalCacheReadTokens + entry.totalOutputTokens;

      const deltaTot = deltaIn + deltaCache + deltaOut;
      if (dBucket) {
        dBucket.inTok = Math.max(0, dBucket.inTok + deltaIn);
        dBucket.cacheTok = Math.max(0, dBucket.cacheTok + deltaCache);
        dBucket.outTok = Math.max(0, dBucket.outTok + deltaOut);
        if (entry.modelRaw && deltaTot !== 0) {
          dBucket.models[entry.modelRaw] = Math.max(0, (dBucket.models[entry.modelRaw] || 0) + deltaTot);
        }
      }

      const evTs = createdMs || entry.lastActiveMs || fallbackMtimeMs || Date.now();
      if (deltaTot > 0 && Date.now() - evTs <= SEVEN_DAYS_MS + 3600000) {
        entry.recentEvents.push({
          tsMs: evTs,
          inTok: Math.max(0, deltaIn),
          cacheTok: Math.max(0, deltaCache),
          outTok: Math.max(0, deltaOut),
          totalTok: Math.max(0, deltaTot)
        });
      }
    }

    // Median output tok/s calculation (Issue #8 fix: use response output_tokens & realistic dt)
    if (!isRepeatStep && effOutTok >= 10 && prevStepTs > 0 && createdMs > prevStepTs) {
      const dtSec = (createdMs - prevStepTs) / 1000;
      if (dtSec >= 0.4 && dtSec <= 180) {
        const speed = Math.round((effOutTok / dtSec) * 10) / 10;
        if (speed >= 2 && speed <= 450) {
          entry.speedSamples.push(speed);
          if (entry.speedSamples.length > 15) entry.speedSamples.shift();
        }
      }
    }
    if (createdMs > 0) entry.lastStepTimestampMs = createdMs;

    entry.lastPlannerStepTok = { inTok: effInTok, cacheTok: effCacheTok, outTok: effOutTok };
    entry.lastPlannerStepDateKey = stepDateKey;

    const isCompletedReply = Boolean(
      !hasTools &&
      stepStatus !== 'RUNNING' &&
      stepStatus !== 'CANCELED' &&
      stepStatus !== 'ERROR' &&
      entry.promptCount > 0
    );
    entry.lastStepIsCompletedReply = isCompletedReply;
    if (isCompletedReply) {
      const respTs = createdMs || entry.lastActiveMs || Date.now();
      entry.lastModelResponseMs = Math.max(entry.lastModelResponseMs || 0, respTs);
      const turnDeltaTok = Math.max(0, entry.totalTokens - entry.turnStartTokens);
      const turnDeltaIn = Math.max(0, entry.totalInputTokens - entry.turnStartInputTokens);
      const turnDeltaCache = Math.max(0, entry.totalCacheReadTokens - entry.turnStartCacheTokens);
      const turnDeltaOut = Math.max(0, entry.totalOutputTokens - entry.turnStartOutputTokens);
      const turnPromptDenom = turnDeltaIn + turnDeltaCache;
      entry.lastCompletedTurn = {
        turnKey: `${entry.id}:${entry.promptCount}:${stepIdx}`,
        promptCount: entry.promptCount,
        stepIndex: stepIdx,
        completedAtMs: respTs,
        deltaTokens: turnDeltaTok,
        deltaInputTokens: turnDeltaIn,
        deltaCacheTokens: turnDeltaCache,
        deltaOutputTokens: turnDeltaOut,
        cacheHitPct: turnPromptDenom > 0 ? Math.round((turnDeltaCache / turnPromptDenom) * 1000) / 10 : 0,
        durationSec: entry.turnStartMs > 0 ? Math.max(1, Math.round((respTs - entry.turnStartMs) / 1000)) : 0,
        modelLabel: entry.modelLabel || 'Gemini'
      };
    }

    if (stepIdx >= 0) entry.lastParsedStepIndex = stepIdx;
    return;
  }

  if (type === 'CHECKPOINT') {
    if (isRepeatStep) return;
    if (stepIdx >= 0) entry.lastParsedStepIndex = stepIdx;
    entry.lastStepIsCompletedReply = false;
    clearPendingWait();
    entry.compactCount += 1;
    if (entry.lastPlannerTokens > 0) {
      entry.compactTriggerTokens.push(entry.lastPlannerTokens);
      if (entry.compactTriggerTokens.length > 20) entry.compactTriggerTokens.shift();
    }
    if (createdMs > 0) {
      entry.lastCompactMs = createdMs;
      entry.lastStepTimestampMs = createdMs;
      if (createdMs >= entry.lastActiveMs) {
        entry.lastActiveIso = createdAt;
        entry.lastActiveMs = createdMs;
      }
    }
    const extraBytes = estimateRawUtf8Bytes(content);
    const summaryTok = Math.max(500, Math.round(extraBytes / 4));
    const baseTok = entry.baseContextTokens > 0 ? entry.baseContextTokens : 20000;
    const estPost = baseTok + summaryTok;
    entry.currentTokens = entry.lastPlannerTokens > 0 ? Math.min(entry.lastPlannerTokens, estPost) : estPost;
    return;
  }

  if (type === 'SYSTEM_MESSAGE') {
    entry.lastStepType = 'SYSTEM_MESSAGE';
    entry.lastStepStatus = typeof obj.status === 'string' ? obj.status : 'DONE';
    entry.lastStepIsCompletedReply = false;
    clearPendingWait();
    if (createdMs > 0) {
      entry.lastStepTimestampMs = createdMs;
      entry.lastStepMs = Math.max(entry.lastStepMs || 0, createdMs);
    }
    if (stepIdx >= 0) entry.lastParsedStepIndex = stepIdx;
  }
}

function updateTranscriptEntry(convId, transcriptPath, appDataDir, existingEntry, preStat) {
  let stat = preStat;
  if (!stat) {
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      return null;
    }
  }

  if (
    existingEntry &&
    existingEntry.size === stat.size &&
    existingEntry.mtimeMs === stat.mtimeMs &&
    existingEntry.parsedBytes === stat.size
  ) {
    const metaChanged = syncEntryAnnotationMeta(existingEntry);
    return { entry: existingEntry, changed: metaChanged };
  }

  const lastLineOffset =
    existingEntry &&
    typeof existingEntry.lastLineOffset === 'number' &&
    existingEntry.lastLineOffset >= 0 &&
    existingEntry.lastLineOffset <= existingEntry.parsedBytes
      ? existingEntry.lastLineOffset
      : 0;

  let canIncremental = Boolean(
    existingEntry &&
    existingEntry.parsedBytes > 0 &&
    stat.size > lastLineOffset &&
    stat.size - lastLineOffset < 16 * 1024 * 1024
  );

  let entry = canIncremental ? existingEntry : createEmptyEntry(convId, transcriptPath, appDataDir);
  syncEntryAnnotationMeta(entry);
  let startOffset = canIncremental ? lastLineOffset : 0;
  let bytesToRead = stat.size - startOffset;

  if (bytesToRead <= 0) {
    entry.mtimeMs = stat.mtimeMs;
    entry.size = stat.size;
    return { entry, changed: false };
  }

  let fd;
  let buf;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    if (canIncremental && startOffset > 0) {
      const probeLen = bytesToRead + 1;
      const probeBuf = Buffer.allocUnsafe(probeLen);
      const probeRead = fs.readSync(fd, probeBuf, 0, probeLen, startOffset - 1);
      const slice = probeBuf.subarray(0, probeRead);
      if (slice.length < 2 || slice[0] !== 0x0a || slice[1] !== 0x7b) {
        canIncremental = false;
        entry = createEmptyEntry(convId, transcriptPath, appDataDir);
        startOffset = 0;
        bytesToRead = stat.size;
        buf = Buffer.allocUnsafe(bytesToRead);
        const fullRead = fs.readSync(fd, buf, 0, bytesToRead, 0);
        buf = buf.subarray(0, fullRead);
      } else {
        buf = slice.subarray(1);
      }
    } else {
      buf = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, startOffset);
      buf = buf.subarray(0, bytesRead);
    }
  } catch {
    return existingEntry ? { entry: existingEntry, changed: false } : null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }

  const lastNewlineIdx = buf.lastIndexOf(0x0a);
  if (lastNewlineIdx < 0) {
    const trimmed = buf.toString('utf8').trim();
    if (!trimmed) {
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
      return { entry, changed: false };
    }
    try {
      JSON.parse(trimmed);
    } catch {
      return existingEntry ? { entry: existingEntry, changed: false } : null;
    }
  }

  const completeBuf = lastNewlineIdx >= 0 ? buf.subarray(0, lastNewlineIdx + 1) : buf;
  const lines = completeBuf.toString('utf8').split('\n');

  let isFirstLine = startOffset === 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    processTranscriptLine(entry, line, isFirstLine, stat.mtimeMs);
    isFirstLine = false;
  }

  let endPos = completeBuf.length;
  while (endPos > 0 && (completeBuf[endPos - 1] === 0x0a || completeBuf[endPos - 1] === 0x0d)) {
    endPos--;
  }
  if (endPos > 0) {
    const prevNlIdx = completeBuf.lastIndexOf(0x0a, endPos - 1);
    entry.lastLineOffset = startOffset + (prevNlIdx >= 0 ? prevNlIdx + 1 : 0);
  }
  entry.parsedBytes = lastNewlineIdx >= 0 ? startOffset + lastNewlineIdx + 1 : stat.size;
  entry.size = stat.size;
  entry.mtimeMs = stat.mtimeMs;

  if (!entry.lastActiveMs) {
    entry.lastActiveMs = stat.mtimeMs;
    entry.lastActiveIso = new Date(stat.mtimeMs).toISOString();
  }

  syncEntryAnnotationMeta(entry);

  // Prune old rolling events (> 8 days)
  const cutoff = Date.now() - (SEVEN_DAYS_MS + 24 * 3600 * 1000);
  if (entry.recentEvents.length > 500) {
    entry.recentEvents = entry.recentEvents.filter((e) => e.tsMs >= cutoff);
  }

  return { entry, changed: true };
}

function buildContextBreakdownForTranscript(convId, transcriptPath, entry, effectiveCeiling) {
  const categoriesMap = {
    file_reads_search: { id: 'file_reads_search', label: '文件读取与搜索', count: 0, bytes: 0, estTokens: 0 },
    code_edits_writes: { id: 'code_edits_writes', label: '代码写入与编辑', count: 0, bytes: 0, estTokens: 0 },
    terminal_tasks: { id: 'terminal_tasks', label: '终端命令与任务', count: 0, bytes: 0, estTokens: 0 },
    subagents_mcp: { id: 'subagents_mcp', label: '子代理 / MCP / 工具', count: 0, bytes: 0, estTokens: 0 }
  };

  const steps = [];
  if (transcriptPath && isFile(transcriptPath)) {
    try {
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          steps.push(JSON.parse(trimmed));
        } catch {}
      }
    } catch {}
  }

  let lastCheckpointIdx = -1;
  let totalCheckpoints = 0;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].type === 'CHECKPOINT') {
      lastCheckpointIdx = i;
      totalCheckpoints += 1;
    }
  }

  const activeSkillsMap = new Map();
  const compactedSkillsMap = new Map();
  const activeToolSteps = [];
  const activeFilesMap = new Map();

  let firstPlannerTotal = 0;
  let firstPlannerCacheRead = 0;
  let lastPlannerTotal = 0;
  let activePromptsCount = 0;
  let activePlannerStepsCount = 0;
  let activeToolCallsCount = 0;
  let userMessagesBytes = 0;
  let assistantTextBytes = 0;
  let checkpointSummaryBytes = 0;

  if (lastCheckpointIdx >= 0 && steps[lastCheckpointIdx]) {
    checkpointSummaryBytes = estimateRawUtf8Bytes(steps[lastCheckpointIdx].content || '');
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const type = step.type || '';
    const isActive = i > lastCheckpointIdx;
    const content = typeof step.content === 'string' ? step.content : '';

    if (isActive && type === 'USER_INPUT') {
      const cleaned = cleanUserPrompt(content);
      if (cleaned) {
        activePromptsCount += 1;
        userMessagesBytes += estimateRawUtf8Bytes(cleaned);
      }
      continue;
    }

    if (isActive && type === 'SYSTEM_MESSAGE' && i > 0) {
      const sysBytes = estimateRawUtf8Bytes(content);
      if (sysBytes > 0) {
        const catKey = SENDER_UUID_RE.test(content) ? 'subagents_mcp' : 'terminal_tasks';
        categoriesMap[catKey].count += 1;
        categoriesMap[catKey].bytes += sysBytes;
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];

      if (isActive) {
        activePlannerStepsCount += 1;
        if (content) assistantTextBytes += estimateRawUtf8Bytes(content);
        const inTok = typeof step.input_tokens === 'number' && step.input_tokens > 0 ? step.input_tokens : 0;
        const cacheTok = typeof step.cache_read_tokens === 'number' && step.cache_read_tokens > 0 ? step.cache_read_tokens : 0;
        const stepTotal = inTok + cacheTok;
        if (stepTotal > 0) {
          if (firstPlannerTotal === 0) {
            firstPlannerTotal = stepTotal;
            firstPlannerCacheRead = cacheTok;
          }
          lastPlannerTotal = stepTotal;
        }
      }

      if (toolCalls.length === 0) continue;

      const turnGenerics = [];
      for (let j = i + 1; j < steps.length; j++) {
        const nextType = steps[j].type || '';
        if (nextType === 'PLANNER_RESPONSE' || nextType === 'CHECKPOINT' || nextType === 'USER_INPUT') break;
        if (nextType === 'GENERIC') turnGenerics.push(steps[j]);
      }

      for (let k = 0; k < toolCalls.length; k++) {
        const tc = toolCalls[k];
        if (!tc || typeof tc !== 'object') continue;
        const toolName = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'unknown';
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        const matchedGeneric = k < turnGenerics.length ? turnGenerics[k] : null;
        const argBytes = estimateToolArgsBytes(args);
        const outputBytes = matchedGeneric ? estimateRawUtf8Bytes(matchedGeneric.content || '') : 0;
        const totalBytes = argBytes + outputBytes;
        const normPath = extractToolFilePath(args);
        const skillInfo = (toolName === 'read_file' || toolName === 'view_file') ? extractSkillFromPath(normPath) : null;

        if (skillInfo) {
          const targetMap = isActive ? activeSkillsMap : compactedSkillsMap;
          const prev = targetMap.get(skillInfo.skillName);
          if (prev) {
            prev.count += 1;
            prev.bytes += totalBytes;
            if (!prev.files.includes(skillInfo.relFile)) prev.files.push(skillInfo.relFile);
          } else {
            targetMap.set(skillInfo.skillName, {
              name: skillInfo.skillName,
              files: [skillInfo.relFile],
              count: 1,
              bytes: totalBytes,
              estTokens: 0
            });
          }
        }

        if (!isActive) continue;
        activeToolCallsCount += 1;

        if (!skillInfo) {
          const catId = classifyToolCategory(toolName);
          categoriesMap[catId].count += 1;
          categoriesMap[catId].bytes += totalBytes;
        }

        activeToolSteps.push({
          stepIndex: typeof step.step_index === 'number' ? step.step_index : i,
          tool: toolName,
          target: formatToolStepTarget(toolName, args),
          bytes: totalBytes,
          argBytes,
          outputBytes,
          estTokens: Math.round(totalBytes / 4)
        });

        const isReadTool = toolName === 'read_file' || toolName === 'view_file';
        const isEditTool =
          toolName === 'edit_file' || toolName === 'write_file' ||
          toolName === 'replace_file_content' || toolName === 'multi_replace_file_content';

        if (!skillInfo && normPath && (isReadTool || isEditTool)) {
          const fKey = normalizePathKey(normPath);
          const parts = normPath.split('/').filter(Boolean);
          const label = parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : (parts[0] || normPath);
          const prev = activeFilesMap.get(fKey);
          if (prev) {
            if (isReadTool) prev.readCount += 1;
            if (isEditTool) prev.editCount += 1;
            prev.totalCount += 1;
            prev.bytes += totalBytes;
          } else {
            activeFilesMap.set(fKey, {
              path: normPath,
              label,
              readCount: isReadTool ? 1 : 0,
              editCount: isEditTool ? 1 : 0,
              totalCount: 1,
              bytes: totalBytes,
              estTokens: 0
            });
          }
        }
      }
    }
  }

  const currentTokens = lastPlannerTotal > 0 ? lastPlannerTotal : (entry?.currentTokens || 0);
  let baseTokens = firstPlannerTotal > 0 ? firstPlannerTotal : (entry?.baseContextTokens || currentTokens);
  if (currentTokens > 0 && baseTokens > currentTokens) baseTokens = currentTokens;
  const activeGrowthTokens = Math.max(0, currentTokens - baseTokens);
  const ceiling = effectiveCeiling || inferDefaultContextWindow(entry?.modelRaw, 0);
  const contextPct = ceiling > 0 ? Math.min(100, Math.round((currentTokens / ceiling) * 1000) / 10) : 0;

  return {
    id: convId,
    title: entry?.title || entry?.firstPrompt?.slice(0, 60) || convId.slice(0, 8),
    modelLabel: entry?.modelLabel || 'Gemini',
    compactCount: Math.max(totalCheckpoints, entry?.compactCount || 0),
    lastCompactMs: entry?.lastCompactMs || 0,
    currentTokens,
    contextCeiling: ceiling,
    contextPct,
    baseTokens,
    cachedSystemPrefixTokens: firstPlannerCacheRead,
    activeGrowthTokens,
    checkpointSummaryEstTokens: Math.round(checkpointSummaryBytes / 4),
    activePromptsCount,
    activePlannerStepsCount,
    activeToolCallsCount,
    userMessagesEstTokens: Math.round(userMessagesBytes / 4),
    assistantTextEstTokens: Math.round(assistantTextBytes / 4),
    activeSkills: [...activeSkillsMap.values()].map((s) => ({ ...s, estTokens: Math.round(s.bytes / 4) })).sort((a, b) => b.bytes - a.bytes),
    compactedSkills: [...compactedSkillsMap.values()].map((s) => ({ ...s, estTokens: Math.round(s.bytes / 4) })).sort((a, b) => b.bytes - a.bytes),
    categories: Object.values(categoriesMap).map((c) => ({ ...c, estTokens: Math.round(c.bytes / 4) })),
    heaviestSteps: activeToolSteps.sort((a, b) => b.bytes - a.bytes).slice(0, 5),
    topFiles: [...activeFilesMap.values()].map((f) => ({ ...f, estTokens: Math.round(f.bytes / 4) })).sort((a, b) => b.bytes - a.bytes).slice(0, 5)
  };
}

class TranscriptEngine {
  constructor(options = {}) {
    this.customAppDataDir = options.appDataDir || '';
    this.defaultContextWindow = Number(options.defaultContextWindow) || 0;
    this.matchWorkspaceFirst = options.matchWorkspaceFirst !== false;
    this.workspaceFolders = Array.isArray(options.workspaceFolders) ? options.workspaceFolders : [];
    this.entries = new Map();
    this.breakdownCache = new Map();
    this.lastScanMs = 0;
  }

  updateOptions(options = {}) {
    if (options.appDataDir !== undefined) this.customAppDataDir = String(options.appDataDir || '').trim();
    if (options.defaultContextWindow !== undefined) this.defaultContextWindow = Number(options.defaultContextWindow) || 0;
    if (options.matchWorkspaceFirst !== undefined) this.matchWorkspaceFirst = Boolean(options.matchWorkspaceFirst);
    if (Array.isArray(options.workspaceFolders)) this.workspaceFolders = options.workspaceFolders;
  }

  resolveAppDataDirs() {
    const dirs = [];
    const seen = new Set();
    const pushIfValid = (d) => {
      if (!d) return;
      const resolved = path.resolve(d);
      const key = normalizePathKey(resolved);
      if (seen.has(key)) return;
      if (isDirectory(path.join(resolved, 'brain'))) {
        seen.add(key);
        dirs.push(resolved);
      }
    };

    if (this.customAppDataDir) {
      pushIfValid(this.customAppDataDir);
      return dirs;
    }
    if (process.env.ANTIGRAVITY_APP_DATA_DIR) pushIfValid(process.env.ANTIGRAVITY_APP_DATA_DIR);

    const geminiRoot = path.join(os.homedir(), '.gemini');
    for (const appName of APP_CANDIDATES) {
      pushIfValid(path.join(geminiRoot, appName));
    }
    return dirs;
  }

  matchesWorkspaceList(entry, folders) {
    if (!entry || !Array.isArray(folders) || !folders.length || !entry.workspacePaths.length) return false;
    const wsNorms = folders.map(normalizePathKey).filter(Boolean);
    for (const p of entry.workspacePaths) {
      for (const ws of wsNorms) {
        if (p === ws || p.startsWith(`${ws}/`)) return true;
      }
    }
    return false;
  }

  matchesCurrentWorkspace(entry) {
    return this.matchesWorkspaceList(entry, this.workspaceFolders);
  }

  inferProjectName(entry, foldersOverride = null) {
    if (!entry) return 'Antigravity';
    const folders = Array.isArray(foldersOverride) ? foldersOverride : this.workspaceFolders;
    const wsNorms = folders.map((w) => ({ raw: w, norm: normalizePathKey(w) })).filter((w) => w.norm);
    for (const p of entry.workspacePaths) {
      for (const ws of wsNorms) {
        if (p === ws.norm || p.startsWith(`${ws.norm}/`)) {
          return path.basename(ws.raw) || 'Workspace';
        }
      }
    }
    if (entry.workspacePaths.length > 0) {
      const parts = entry.workspacePaths[0].split('/').filter(Boolean);
      if (parts.length >= 2) return parts[parts.length - 2];
    }
    if (entry.title) return entry.title.slice(0, 20);
    return 'Antigravity';
  }

  refresh(force = false) {
    const now = Date.now();
    if (!force && now - this.lastScanMs < 400) {
      return { changed: false, appDataDirs: this.resolveAppDataDirs() };
    }
    this.lastScanMs = now;

    const appDataDirs = this.resolveAppDataDirs();
    const discoveredIds = new Set();
    let anyChanged = false;

    for (const appDir of appDataDirs) {
      const brainDir = path.join(appDir, 'brain');
      let convDirs = [];
      try {
        convDirs = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const d of convDirs) {
        if (!d.isDirectory() || !UUID_RE.test(d.name)) continue;
        const convId = d.name.toLowerCase();
        if (discoveredIds.has(convId)) continue;
        const transcriptPath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        let stat;
        try {
          stat = fs.statSync(transcriptPath);
          if (!stat.isFile()) continue;
        } catch {
          continue;
        }
        discoveredIds.add(convId);
        const existing = this.entries.get(convId);
        const res = updateTranscriptEntry(convId, transcriptPath, appDir, existing, stat);
        if (res && res.entry) {
          this.entries.set(convId, res.entry);
          if (res.changed) anyChanged = true;
        }
      }
    }

    for (const id of [...this.entries.keys()]) {
      if (!discoveredIds.has(id)) {
        this.entries.delete(id);
        this.breakdownCache.delete(id);
        anyChanged = true;
      }
    }

    return { changed: anyChanged, appDataDirs };
  }

  refreshConversation(convId, appDataDir = '') {
    const id = String(convId || '').trim().toLowerCase();
    if (!UUID_RE.test(id)) return false;
    const existing = this.entries.get(id);
    const candidateDirs = appDataDir ? [appDataDir] : this.resolveAppDataDirs();
    for (const dir of candidateDirs) {
      const transcriptPath = path.join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        stat = fs.statSync(transcriptPath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }
      const res = updateTranscriptEntry(id, transcriptPath, dir, existing, stat);
      if (res && res.entry) {
        this.entries.set(id, res.entry);
        return Boolean(res.changed);
      }
      return false;
    }
    return false;
  }

  getNextWaitDelayMs(nowMs = Date.now()) {
    let soonestMs = null;
    for (const entry of this.entries.values()) {
      if (entry.isSubagent) continue;
      const remaining = getEntryPendingWaitRemainingMs(entry, nowMs);
      if (remaining !== null && (soonestMs === null || remaining < soonestMs)) {
        soonestMs = remaining;
      }
    }
    return soonestMs;
  }

  getGlobalObservedCeiling() {
    const samples = [];
    for (const entry of this.entries.values()) {
      if (Array.isArray(entry.compactTriggerTokens)) {
        for (const t of entry.compactTriggerTokens.slice(-5)) samples.push(t);
      }
    }
    return computeMedian(samples);
  }

  computeEffectiveCeiling(entry, globalObservedCeiling) {
    if (this.defaultContextWindow > 0) return this.defaultContextWindow;
    const localMed = computeMedian((entry?.compactTriggerTokens || []).slice(-10));
    if (localMed > 0) return localMed;
    if (globalObservedCeiling > 0 && entry && entry.currentTokens <= globalObservedCeiling * 1.15) {
      return globalObservedCeiling;
    }
    return inferDefaultContextWindow(entry?.modelRaw, 0);
  }

  computeRollingUsage(nowMs = Date.now()) {
    const cutoff5h = nowMs - FIVE_HOURS_MS;
    const cutoff7d = nowMs - SEVEN_DAYS_MS;
    let tokens5h = 0;
    let output5h = 0;
    let tokens7d = 0;
    let oldest5hTs = 0;

    for (const entry of this.entries.values()) {
      for (const ev of entry.recentEvents) {
        if (ev.tsMs >= cutoff7d) {
          tokens7d += ev.totalTok;
          if (ev.tsMs >= cutoff5h) {
            tokens5h += ev.totalTok;
            output5h += ev.outTok;
            if (!oldest5hTs || ev.tsMs < oldest5hTs) oldest5hTs = ev.tsMs;
          }
        }
      }
    }

    const reset5hMs = oldest5hTs > 0 ? Math.max(0, oldest5hTs + FIVE_HOURS_MS - nowMs) : 0;
    const todayKey = formatLocalDateKey(nowMs);
    let tokensToday = 0;
    let roundsToday = 0;
    for (const entry of this.entries.values()) {
      const b = entry.dailyUsage[todayKey];
      if (b) {
        tokensToday += (b.inTok || 0) + (b.cacheTok || 0) + (b.outTok || 0);
        roundsToday += b.rounds || 0;
      }
    }

    return { tokens5h, output5h, reset5hMs, tokens7d, tokensToday, roundsToday };
  }

  getSnapshot(preferredConvId = '', nowMs = Date.now(), options = {}) {
    const appDataDirs = options.skipRefresh
      ? this.resolveAppDataDirs()
      : this.refresh(false).appDataDirs;
    const globalCeiling = this.getGlobalObservedCeiling();
    const effectiveFolders = Array.isArray(options.workspaceFoldersOverride)
      ? options.workspaceFoldersOverride
      : this.workspaceFolders;
    const aggregateBgThinking = Boolean(options.aggregateBackgroundThinking);

    const allMainEntries = [...this.entries.values()]
      .filter((e) => !e.isSubagent)
      .sort((a, b) => (b.lastActiveMs || b.mtimeMs || 0) - (a.lastActiveMs || a.mtimeMs || 0));

    let activeEntry = null;
    if (preferredConvId && this.entries.has(preferredConvId.toLowerCase())) {
      activeEntry = this.entries.get(preferredConvId.toLowerCase());
    } else if (this.matchWorkspaceFirst && effectiveFolders.length > 0) {
      activeEntry = allMainEntries.find((e) => this.matchesWorkspaceList(e, effectiveFolders)) || allMainEntries[0] || null;
    } else {
      activeEntry = allMainEntries[0] || null;
    }

    // Collect waiting alerts & background thinking across ALL recent main conversations
    const waitingAlerts = [];
    const bgThinkingEntries = [];
    for (const e of allMainEntries.slice(0, 20)) {
      const w = getEntryWaitState(e, nowMs);
      if (w) {
        waitingAlerts.push({
          convId: e.id,
          projectName: this.inferProjectName(e, effectiveFolders),
          title: e.title || e.firstPrompt.slice(0, 40) || e.id.slice(0, 8),
          kind: w.kind,
          label: w.label,
          toolName: w.toolName,
          stepIndex: w.stepIndex,
          key: `${e.id}:${w.stepIndex}:${w.kind}`,
          elapsedMs: w.elapsedMs
        });
      } else if ((!activeEntry || e.id !== activeEntry.id) && isEntryThinking(e, nowMs)) {
        bgThinkingEntries.push(e);
      }
    }

    const backgroundThinking = bgThinkingEntries.length > 0
      ? {
          count: bgThinkingEntries.length,
          convId: bgThinkingEntries[0].id,
          projectName: this.inferProjectName(bgThinkingEntries[0], effectiveFolders),
          title: bgThinkingEntries[0].title || bgThinkingEntries[0].firstPrompt.slice(0, 40) || bgThinkingEntries[0].id.slice(0, 8)
        }
      : null;

    const rolling = this.computeRollingUsage(nowMs);
    const conversations = allMainEntries.slice(0, 40).map((e) => {
      const ceiling = this.computeEffectiveCeiling(e, globalCeiling);
      const ctxPct = ceiling > 0 ? Math.min(100, Math.round((e.currentTokens / ceiling) * 1000) / 10) : 0;
      const promptDenom = e.totalInputTokens + e.totalCacheReadTokens;
      const cacheHitPct = promptDenom > 0 ? Math.round((e.totalCacheReadTokens / promptDenom) * 1000) / 10 : 0;
      const waitInfo = getEntryWaitState(e, nowMs);
      const thinking = isEntryThinking(e, nowMs);
      return {
        id: e.id,
        title: e.title || e.firstPrompt.slice(0, 50) || `会话 ${e.id.slice(0, 8)}`,
        projectName: this.inferProjectName(e, effectiveFolders),
        matchesWorkspace: this.matchesWorkspaceList(e, effectiveFolders),
        modelRaw: e.modelRaw,
        modelLabel: e.modelLabel || 'Gemini',
        promptCount: e.promptCount,
        stepCount: e.stepCount,
        compactCount: e.compactCount,
        currentTokens: e.currentTokens,
        contextCeiling: ceiling,
        contextPct: ctxPct,
        totalTokens: e.totalTokens,
        totalInputTokens: e.totalInputTokens,
        totalCacheReadTokens: e.totalCacheReadTokens,
        totalOutputTokens: e.totalOutputTokens,
        cacheHitPct,
        speedTokPerSec: computeMedian(e.speedSamples),
        lastActiveMs: e.lastActiveMs || e.mtimeMs || 0,
        lastActiveIso: e.lastActiveIso || '',
        state: waitInfo ? 'wait' : (thinking ? 'eat' : 'idle'),
        waitInfo
      };
    });

    if (!activeEntry) {
      const fallbackPose = waitingAlerts.length > 0
        ? 'wait'
        : (aggregateBgThinking && backgroundThinking ? 'eat' : 'idle');
      return {
        hasData: false,
        appDataDirs,
        activeConvId: '',
        pose: fallbackPose,
        isThinking: fallbackPose === 'eat',
        waitingAlerts,
        activeWait: waitingAlerts[0] || null,
        backgroundThinking,
        active: null,
        rolling,
        conversations
      };
    }

    const ceiling = this.computeEffectiveCeiling(activeEntry, globalCeiling);
    const contextPct = ceiling > 0 ? Math.min(100, Math.round((activeEntry.currentTokens / ceiling) * 1000) / 10) : 0;
    const promptDenom = activeEntry.totalInputTokens + activeEntry.totalCacheReadTokens;
    const cacheHitPct = promptDenom > 0 ? Math.round((activeEntry.totalCacheReadTokens / promptDenom) * 1000) / 10 : 0;
    const activeEntryWait = getEntryWaitState(activeEntry, nowMs);
    const activeWait = activeEntryWait
      ? {
          convId: activeEntry.id,
          projectName: this.inferProjectName(activeEntry, effectiveFolders),
          title: activeEntry.title || activeEntry.firstPrompt.slice(0, 40) || activeEntry.id.slice(0, 8),
          ...activeEntryWait,
          key: `${activeEntry.id}:${activeEntryWait.stepIndex}:${activeEntryWait.kind}`
        }
      : (waitingAlerts[0] || null);
    const activeThinking = isEntryThinking(activeEntry, nowMs);
    const thinking = activeThinking || Boolean(aggregateBgThinking && backgroundThinking);
    const pose = activeWait ? 'wait' : (thinking ? 'eat' : 'idle');

    return {
      hasData: true,
      appDataDirs,
      activeConvId: activeEntry.id,
      pose,
      isThinking: thinking,
      waitingAlerts,
      activeWait,
      backgroundThinking,
      active: {
        id: activeEntry.id,
        title: activeEntry.title || activeEntry.firstPrompt.slice(0, 50) || `会话 ${activeEntry.id.slice(0, 8)}`,
        projectName: this.inferProjectName(activeEntry, effectiveFolders),
        matchesWorkspace: this.matchesWorkspaceList(activeEntry, effectiveFolders),
        modelRaw: activeEntry.modelRaw,
        modelLabel: activeEntry.modelLabel || 'Gemini',
        promptCount: activeEntry.promptCount,
        stepCount: activeEntry.stepCount,
        compactCount: activeEntry.compactCount,
        currentTokens: activeEntry.currentTokens,
        contextCeiling: ceiling,
        contextPct,
        baseContextTokens: activeEntry.baseContextTokens,
        totalInputTokens: activeEntry.totalInputTokens,
        totalCacheReadTokens: activeEntry.totalCacheReadTokens,
        totalOutputTokens: activeEntry.totalOutputTokens,
        totalTokens: activeEntry.totalTokens,
        cacheHitPct,
        speedTokPerSec: computeMedian(activeEntry.speedSamples),
        lastActiveMs: activeEntry.lastActiveMs || activeEntry.mtimeMs || 0,
        lastCompletedTurn: activeEntry.lastCompletedTurn
      },
      rolling,
      conversations
    };
  }

  getConversationBreakdown(convId) {
    this.refresh(false);
    const id = String(convId || '').toLowerCase();
    const entry = this.entries.get(id);
    if (!entry) return null;

    const cacheKey = `${entry.size}:${entry.mtimeMs}:${this.defaultContextWindow}`;
    const cached = this.breakdownCache.get(id);
    if (cached && cached.cacheKey === cacheKey) return cached.data;

    const globalCeiling = this.getGlobalObservedCeiling();
    const ceiling = this.computeEffectiveCeiling(entry, globalCeiling);
    const data = buildContextBreakdownForTranscript(id, entry.transcriptPath, entry, ceiling);
    this.breakdownCache.set(id, { cacheKey, data });
    return data;
  }

  getDailyTokenStats(days = 126, nowMs = Date.now()) {
    this.refresh(false);
    const totalDays = Math.max(7, Math.min(365, Number(days) || 126));
    const dayMap = new Map();

    for (const entry of this.entries.values()) {
      for (const [dateKey, b] of Object.entries(entry.dailyUsage || {})) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
        let agg = dayMap.get(dateKey);
        if (!agg) {
          agg = { date: dateKey, inTok: 0, cacheTok: 0, outTok: 0, totalTok: 0, rounds: 0, steps: 0, models: {} };
          dayMap.set(dateKey, agg);
        }
        agg.inTok += b.inTok || 0;
        agg.cacheTok += b.cacheTok || 0;
        agg.outTok += b.outTok || 0;
        agg.totalTok = agg.inTok + agg.cacheTok + agg.outTok;
        agg.rounds += b.rounds || 0;
        agg.steps += b.steps || 0;
        for (const [mKey, mVal] of Object.entries(b.models || {})) {
          agg.models[mKey] = (agg.models[mKey] || 0) + (mVal || 0);
        }
      }
    }

    const today = new Date(nowMs);
    today.setHours(12, 0, 0, 0);

    // Build contiguous array of totalDays ending today
    const rawCells = [];
    for (let offset = totalDays - 1; offset >= 0; offset--) {
      const d = new Date(today.getTime() - offset * 86400000);
      const key = formatLocalDateKey(d.getTime());
      const agg = dayMap.get(key) || { date: key, inTok: 0, cacheTok: 0, outTok: 0, totalTok: 0, rounds: 0, steps: 0, models: {} };
      const denom = agg.inTok + agg.cacheTok;
      const cacheHitPct = denom > 0 ? Math.round((agg.cacheTok / denom) * 1000) / 10 : 0;
      let topModelRaw = '';
      let topModelTok = 0;
      for (const [mk, mv] of Object.entries(agg.models)) {
        if (mv > topModelTok) {
          topModelTok = mv;
          topModelRaw = mk;
        }
      }
      rawCells.push({
        date: key,
        weekday: d.getDay(),
        inputTokens: agg.inTok,
        cacheReadTokens: agg.cacheTok,
        outputTokens: agg.outTok,
        totalTokens: agg.totalTok,
        rounds: agg.rounds,
        steps: agg.steps,
        cacheHitPct,
        topModel: topModelRaw ? formatModelLabel(topModelRaw) : '',
        models: Object.entries(agg.models)
          .map(([mk, mv]) => ({ model: formatModelLabel(mk), tokens: mv }))
          .sort((a, b) => b.tokens - a.tokens)
      });
    }

    const nonZeroTotals = rawCells.map((c) => c.totalTokens).filter((v) => v > 0).sort((a, b) => a - b);
    const q1 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.25)] : 0;
    const q2 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.5)] : 0;
    const q3 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.75)] : 0;

    const cells = rawCells.map((c) => {
      let level = 0;
      if (c.totalTokens > 0) {
        if (c.totalTokens >= q3 && q3 > 0) level = 4;
        else if (c.totalTokens >= q2 && q2 > 0) level = 3;
        else if (c.totalTokens >= q1 && q1 > 0) level = 2;
        else level = 1;
      }
      return { ...c, level };
    });

    const sumTail = (n) => cells.slice(-n).reduce((acc, c) => acc + c.totalTokens, 0);
    let streakDays = 0;
    for (let i = cells.length - 1; i >= 0; i--) {
      if (cells[i].totalTokens > 0) streakDays += 1;
      else if (i < cells.length - 1) break;
    }
    let bestDay = null;
    for (const c of cells) {
      if (c.totalTokens > 0 && (!bestDay || c.totalTokens > bestDay.totalTokens)) bestDay = c;
    }

    return {
      generatedAtMs: nowMs,
      days: totalDays,
      summary: {
        todayTokens: cells[cells.length - 1]?.totalTokens || 0,
        last7dTokens: sumTail(7),
        last14dTokens: sumTail(14),
        last30dTokens: sumTail(30),
        totalWindowTokens: cells.reduce((acc, c) => acc + c.totalTokens, 0),
        activeDays: cells.filter((c) => c.totalTokens > 0).length,
        streakDays,
        bestDay: bestDay ? { date: bestDay.date, totalTokens: bestDay.totalTokens } : null
      },
      cells
    };
  }
}

module.exports = {
  TranscriptEngine,
  classifyToolCallsWait,
  isTurboPermissionPreset,
  getEntryWaitState,
  getEntryPendingWaitRemainingMs,
  isEntryThinking,
  formatModelLabel,
  formatLocalDateKey,
  computeMedian,
  updateTranscriptEntry,
  buildContextBreakdownForTranscript
};
