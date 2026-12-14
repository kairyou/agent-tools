#!/usr/bin/env node
// Records agent session activity into a work log.
//
// Wired as an agent hook (UserPromptSubmit / PreToolUse / PostToolUse / Stop).
// Claude Code and Codex run it directly from their hook config; OpenCode goes
// through the opencode-plugin.mjs adapter, which synthesizes these payloads.
// Antigravity CLI normalizes its native events against the transcript.
// Configured via `log` in ~/.agent-tools/config.jsonc:
//   enabled   default true; false pauses recording without uninstalling
//   output    daily: a single markdown file; detailed: a directory of <date>.md
//   language  zh | en (detailed report headings; daily entries carry no chrome)
//   format    daily | detailed
//   projects  optional allowlist of directories; only sessions inside them are
//             recorded, and an entry may override format/output/language
//
// State and diff snapshots live in ~/.agent-tools/cache/log/ and only the
// current day is kept. Sessions across agents share that state, so each run
// takes ~/.agent-tools/cache/log/<date>.lock for the whole read-update-render
// cycle; an event that cannot get the lock within seconds is dropped rather
// than corrupting the day.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { agyLogInput } from "./agy-hook.mjs";

const MAX_SNAPSHOT_BYTES = 512 * 1024;
const MIN_RESULT_SUMMARY_LENGTH = 24;
const DAILY_ITEM_TARGET_CHARS = 160;
const DAILY_ITEM_HARD_MAX_CHARS = 320;
// Give interrupted writes time to age out without racing a writer across midnight.
const STALE_WRITE_MS = 24 * 60 * 60 * 1_000;
const STAGED_WRITE_PATTERN = /^\.log-write-[a-f\d-]{36}\.tmp$/;

const INSTALL_ROOT = process.env.AGENT_TOOLS_HOME || path.join(os.homedir(), ".agent-tools");
const CACHE_ROOT = path.join(INSTALL_ROOT, "cache", "log");

async function main() {
  const rawInput = await readStdin();
  if (!rawInput.trim()) return;

  let hookInput;
  try {
    hookInput = JSON.parse(stripBom(rawInput));
  } catch (error) {
    console.error(`[agent-tools log] Failed to parse hook input: ${error.message}`);
    return;
  }

  const agy = process.argv.includes("--agent=agy");
  const eventName = agy ? hookInput?.hookEventName : getEventName(hookInput);
  if (!["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"].includes(eventName)) {
    return;
  }

  const config = await loadLogConfig();
  if (!config.enabled) return;
  const cwd = eventCwd(hookInput);
  const scope = matchScope(config, cwd);
  if (config.projects.length > 0 && !scope) return;
  const effective = scope || config;
  // Turns are grouped for rendering by their output target, not by project:
  // scopes that inherit the same output must land in the same file instead of
  // overwriting each other's entries.
  const scopeKey = `${effective.format}|${pathKey(effective.output)}`;

  if (agy) {
    hookInput = await agyLogInput(hookInput);
    if (!hookInput) return;
  }

  const now = new Date();
  const day = formatLocalDate(now);
  const statePath = path.join(CACHE_ROOT, `${day}.state.json`);
  const snapshotsRoot = path.join(CACHE_ROOT, `${day}.snapshots`);

  await fs.mkdir(CACHE_ROOT, { recursive: true });

  // Read, update and render under one lock: concurrent sessions across agents
  // otherwise overwrite each other's turns, and on Windows their simultaneous
  // renames fail outright with EPERM.
  const release = await acquireLock(path.join(CACHE_ROOT, `${day}.lock`));
  if (!release) {
    await debugLog(`dropped ${eventName}: could not acquire ${day}.lock`);
    return;
  }
  try {
    await cleanupCache(day);
    const state = await loadState(statePath, day);
    await handleEvent(state, hookInput, {
      now,
      snapshotsRoot,
      effective,
      scopeKey,
      scopePath: scope?.path || "",
    });
    await writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);

    if (effective.format === "detailed") {
      const report = await renderDetailedReport(state, {
        snapshotsRoot,
        language: effective.language,
        scopeKey,
      });
      await fs.mkdir(effective.output, { recursive: true });
      await writeFileAtomic(path.join(effective.output, `${day}.md`), report);
    } else {
      await updateDailyFile(effective.output, day, buildDailyItems(state, scopeKey));
    }
  } finally {
    await release();
  }
}

// ---- Cross-process lock. ----

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 25;
// A hook run is short; a lock older than this belongs to a process that died.
const LOCK_STALE_MS = 30_000;

async function acquireLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.close();
      return async () => {
        try {
          await fs.unlink(lockPath);
        } catch {
          // Already reclaimed as stale by another process.
        }
      };
    } catch (error) {
      if (error?.code !== "EEXIST") return null;
      const age = await fs
        .stat(lockPath)
        .then(({ mtimeMs }) => Date.now() - mtimeMs)
        .catch(() => 0);
      if (age > LOCK_STALE_MS) {
        await fs.unlink(lockPath).catch(() => {});
        continue;
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function debugLog(message) {
  if (process.env.AGENT_TOOLS_LOG_DEBUG !== "1") return;
  try {
    await fs.appendFile(path.join(CACHE_ROOT, "debug.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Diagnostics must never break logging.
  }
}

function eventCwd(input) {
  return firstNonEmpty(input?.cwd, input?.workspace, input?.project_dir) || process.cwd();
}

// ---- Config. ----

async function loadLogConfig() {
  let parsed = {};
  try {
    const raw = await fs.readFile(path.join(INSTALL_ROOT, "config.jsonc"), "utf8");
    parsed = parseJsonc(stripBom(raw), [], { allowTrailingComma: true }) || {};
  } catch {
    // Missing or unreadable config falls back to defaults below.
  }
  const section = isPlainObject(parsed.log) ? parsed.log : {};
  const enabled = section.enabled !== false;
  // Keep existing file-based configurations on daily while new installs use
  // detailed by default. Explicit format always wins.
  const inferredFormat =
    section.format === undefined &&
    typeof section.output === "string" &&
    section.output.trim().toLowerCase().endsWith(".md")
      ? "daily"
      : "detailed";
  const format = pickFormat(section.format, inferredFormat);
  const language = pickLanguage(section.language, "zh");
  const output = pickOutput(section.output, format, defaultOutput(format));

  // Optional allowlist; entries may override format/language/output per project.
  const projects = [];
  if (Array.isArray(section.projects)) {
    for (const item of section.projects) {
      const entry = typeof item === "string" ? { path: item } : isPlainObject(item) ? item : null;
      if (!entry || typeof entry.path !== "string" || !entry.path.trim()) continue;
      const scopeFormat = pickFormat(entry.format, format);
      projects.push({
        path: path.resolve(expandHome(entry.path.trim())),
        format: scopeFormat,
        language: pickLanguage(entry.language, language),
        // An entry that switches format without naming an output cannot reuse
        // the top-level one (file vs directory), so it gets the built-in default.
        output: pickOutput(entry.output, scopeFormat, scopeFormat === format ? output : defaultOutput(scopeFormat)),
      });
    }
  }
  return { enabled, format, language, output, projects };
}

function pickFormat(value, fallback) {
  return value === "detailed" || value === "daily" ? value : fallback;
}

function pickLanguage(value, fallback) {
  return value === "en" || value === "zh" ? value : fallback;
}

function defaultOutput(format) {
  return path.join(INSTALL_ROOT, "logs", format === "detailed" ? "ai-log" : "ai-log.md");
}

function pickOutput(value, format, fallback) {
  return typeof value === "string" && value.trim()
    ? path.resolve(expandHome(value.trim()))
    : fallback;
}

function pathKey(value) {
  const normalized = normalizePath(path.resolve(value));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function matchScope(config, cwd) {
  const key = pathKey(cwd);
  let best = null;
  for (const entry of config.projects) {
    const entryKey = pathKey(entry.path);
    if (key !== entryKey && !key.startsWith(`${entryKey}/`)) continue;
    if (!best || entryKey.length > pathKey(best.path).length) best = entry;
  }
  return best;
}

// ---- Event handling. ----

async function handleEvent(state, input, context) {
  const timestamp = formatLocalDateTime(context.now);
  const eventName = getEventName(input);
  const sessionId = getSessionId(input);
  const session = ensureSession(state, sessionId, timestamp);
  session.last_time = timestamp;

  if (eventName === "UserPromptSubmit") {
    const last = session.turns[session.turns.length - 1];
    // A Stop that arrived before its prompt left a turn holding only an
    // outcome; fill this prompt in rather than splitting one exchange in two.
    if (last && !last.request_text && last.result_summary) {
      last.request_text = excerptMultiline(getPromptText(input), 1600);
      return;
    }
    // Otherwise always start a turn, even for greetings: reusing the previous
    // turn would let this prompt's Stop overwrite the previous result summary.
    // Trivial turns are filtered at render time instead.
    session.turns.push(
      createTurn(session, timestamp, getPromptText(input), resolveProjectLabel(input, context.scopePath), context.scopeKey)
    );
    return;
  }

  let turn;
  if (input.agy_turn_id) {
    turn = session.turns.find((entry) => entry.agy_turn_id === input.agy_turn_id);
    if (!turn) {
      turn = createTurn(session, timestamp, getPromptText(input), resolveProjectLabel(input, context.scopePath), context.scopeKey);
      turn.agy_turn_id = input.agy_turn_id;
      session.turns.push(turn);
    }
  } else {
    turn = ensureCurrentTurn(session, timestamp, resolveProjectLabel(input, context.scopePath), context.scopeKey);
  }
  turn.last_time = timestamp;

  if (eventName === "PreToolUse") {
    // Baseline snapshots only feed the detailed report's diff column.
    if (context.effective.format === "detailed") {
      await captureBaselineSnapshot(turn, sessionId, input, {
        timestamp,
        snapshotsRoot: context.snapshotsRoot,
      });
    }
    return;
  }

  if (eventName === "Stop") {
    const summary = excerptMultiline(getOutcomeText(input), 900);
    if (summary) turn.result_summary = summary;
    return;
  }

  if (typeof input.agy_tool_call_id === "string" && input.agy_tool_call_id) {
    turn.agy_tool_calls ??= [];
    if (turn.agy_tool_calls.includes(input.agy_tool_call_id)) return;
    turn.agy_tool_calls.push(input.agy_tool_call_id);
  }
  recordToolUse(turn, input, { timestamp });
}

function resolveProjectLabel(input, scopePath) {
  const cwd = eventCwd(input);
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const base = (result.status === 0 && result.stdout.trim()) || cwd;
  // A scope deeper than the repo (a monorepo team dir such as src/webfront)
  // labels entries better than the repo name; a scope broader than the repo
  // (a directory holding many repos) keeps the repo name.
  if (scopePath) {
    const baseKey = pathKey(base);
    const scopeKey = pathKey(scopePath);
    if (scopeKey === baseKey || scopeKey.startsWith(`${baseKey}/`)) {
      return path.basename(scopePath);
    }
  }
  return path.basename(base);
}

async function cleanupCache(day) {
  let entries = [];
  try {
    entries = await fs.readdir(CACHE_ROOT, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries.map(async (entry) => {
      const isState = entry.isFile() && /^\d{4}-\d{2}-\d{2}\.(state\.json|lock)$/.test(entry.name);
      const isSnapshots = entry.isDirectory() && /^\d{4}-\d{2}-\d{2}\.snapshots$/.test(entry.name);
      const isStagedWrite = entry.isFile() && STAGED_WRITE_PATTERN.test(entry.name);
      const file = path.join(CACHE_ROOT, entry.name);
      try {
        if (isStagedWrite) {
          const { mtimeMs } = await fs.stat(file);
          if (Date.now() - mtimeMs > STALE_WRITE_MS) await fs.unlink(file);
        } else if ((isState || isSnapshots) && !entry.name.startsWith(day)) {
          await fs.rm(file, { recursive: true, force: true });
        }
      } catch {
        // Cache cleanup must never block logging.
      }
    })
  );
}

async function loadState(statePath, day) {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, "utf8"));
    if (
      isPlainObject(parsed) &&
      parsed.date === day &&
      isPlainObject(parsed.sessions)
    ) {
      return parsed;
    }
  } catch {
    // Fresh day or unreadable state; rebuild below.
  }
  return { date: day, sessions: {} };
}

function ensureSession(state, sessionId, timestamp) {
  if (!state.sessions[sessionId]) {
    state.sessions[sessionId] = { first_time: timestamp, last_time: timestamp, turns: [] };
  }
  return state.sessions[sessionId];
}

function ensureCurrentTurn(session, timestamp, project, scopeKey) {
  if (!Array.isArray(session.turns)) session.turns = [];
  const currentTurn = session.turns[session.turns.length - 1];
  if (currentTurn) return currentTurn;
  const fallbackTurn = createTurn(session, timestamp, "", project, scopeKey);
  session.turns.push(fallbackTurn);
  return fallbackTurn;
}

function createTurn(session, timestamp, requestText, project, scopeKey) {
  const turnIndex = Array.isArray(session.turns) ? session.turns.length + 1 : 1;
  return {
    turn_id: `turn-${turnIndex}-${simpleHash(`${timestamp}-${requestText}`).slice(0, 8)}`,
    first_time: timestamp,
    last_time: timestamp,
    project: project || "",
    scope: scopeKey || "",
    request_text: excerptMultiline(requestText || "", 1600),
    result_summary: "",
    bash_commands: 0,
    verification_commands: 0,
    files: {},
  };
}

function ensureTurnFile(turn, fileKey, relativePath, absolutePath, timestamp) {
  if (!turn.files[fileKey]) {
    turn.files[fileKey] = {
      rel: relativePath,
      abs: absolutePath,
      writes: 0,
      edits: 0,
      first_time: timestamp,
      last_time: timestamp,
      snapshot_kind: "",
    };
  }
  return turn.files[fileKey];
}

function recordToolUse(turn, input, context) {
  const toolName = getToolName(input);

  if (toolName === "Bash") {
    const kind = classifyCommand(getShellCommand(input));
    turn.bash_commands += 1;
    if (["test", "lint", "typecheck", "build", "format"].includes(kind)) {
      turn.verification_commands += 1;
    }
    return;
  }

  if (!["Write", "Edit", "MultiEdit"].includes(toolName)) return;

  const located = locateToolFile(input);
  if (!located) return;

  const turnFile = ensureTurnFile(turn, located.key, located.rel, located.abs, context.timestamp);
  turnFile.last_time = context.timestamp;
  if (!turnFile.snapshot_kind) turnFile.snapshot_kind = "unknown";

  if (toolName === "Write") turnFile.writes += 1;
  else turnFile.edits += 1;
}

function locateToolFile(input) {
  const rawPath = getToolFilePath(input);
  if (!rawPath) return null;
  const cwd = firstNonEmpty(input?.cwd, input?.workspace, input?.project_dir) || process.cwd();
  const abs = normalizePath(path.resolve(cwd, rawPath));
  const cwdNormalized = normalizePath(path.resolve(cwd));
  const rel = abs.toLowerCase().startsWith(`${cwdNormalized.toLowerCase()}/`)
    ? abs.slice(cwdNormalized.length + 1)
    : abs;
  const key = process.platform === "win32" ? abs.toLowerCase() : abs;
  return { key, rel, abs };
}

// ---- Baseline snapshots (detailed format only). ----

async function captureBaselineSnapshot(turn, sessionId, input, context) {
  const toolName = getToolName(input);
  if (!["Write", "Edit", "MultiEdit"].includes(toolName)) return;

  const located = locateToolFile(input);
  if (!located) return;

  const turnFile = ensureTurnFile(turn, located.key, located.rel, located.abs, context.timestamp);
  if (turnFile.snapshot_kind) return;

  turnFile.snapshot_kind = await createSnapshotFile(
    buildSnapshotKey(sessionId, turn.turn_id),
    located,
    context.snapshotsRoot
  );
}

async function createSnapshotFile(snapshotKey, located, snapshotsRoot) {
  let stats;
  try {
    stats = await fs.stat(located.abs);
  } catch (error) {
    return error?.code === "ENOENT" ? "missing" : "unknown";
  }
  if (!stats.isFile()) return "unknown";
  if (stats.size > MAX_SNAPSHOT_BYTES) return "large";

  let buffer;
  try {
    buffer = await fs.readFile(located.abs);
  } catch {
    return "unknown";
  }
  if (buffer.includes(0)) return "binary";

  const snapshotPath = getSnapshotPath(snapshotsRoot, snapshotKey, located);
  await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
  await fs.writeFile(snapshotPath, buffer);
  return "text";
}

function getSnapshotPath(snapshotsRoot, snapshotKey, located) {
  return path.join(snapshotsRoot, sanitizeDirName(snapshotKey), `${simpleHash(located.key)}-${path.basename(located.abs)}`);
}

function buildSnapshotKey(sessionId, turnId) {
  return `${sessionId}-${turnId}`;
}

function sanitizeDirName(value) {
  const normalized = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return `${normalized || "session"}-${simpleHash(value).slice(0, 8)}`;
}

// ---- Daily format: one file, one dated entry per day, marker-guarded. The
// markers use the `log:` namespace (the capability name); at-daily-log stamps
// `daily-log:` markers, so a shared output file never collides. ----

function buildDailyItems(state, scopeKey) {
  const items = [];
  for (const session of orderedSessions(state)) {
    for (const turn of session.turns || []) {
      if (String(turn.scope || "") !== scopeKey) continue;
      const text = dailyItemText(turn);
      if (!text) continue;
      items.push({ first_time: turn.first_time, project: turn.project || "", text });
    }
  }
  items.sort((a, b) => String(a.first_time).localeCompare(String(b.first_time)));
  return items;
}

function dailyItemText(turn) {
  const request = String(turn.request_text || "");
  const outcome = String(turn.result_summary || "");
  // Daily is an outcome index, not a prompt inbox. Keep request-only turns in
  // detailed reports, but do not present an unfinished question as completed
  // work in the compact daily file.
  if (!outcome || !hasSubstantiveTurn(request, outcome) || isTrivialTurn(request, outcome)) return "";
  const source = outcome;
  // Flattened rather than first-line: a structured summary often opens with a
  // preamble line, and the substance sits in the lines after it.
  const flattened = source
    .split("\n")
    .map((line) => line.replace(/^[#>*\-\s`|]+/, "").trim())
    .filter(Boolean)
    .join(" ");
  if (!flattened) return "";
  return truncateDailyItem(flattened);
}

function truncateDailyItem(text) {
  if (text.length <= DAILY_ITEM_HARD_MAX_CHARS) return text;
  const limit = DAILY_ITEM_HARD_MAX_CHARS - 3;
  const prefix = text.slice(0, limit);
  // Prefer the longest complete sentence within the hard cap. The target is a
  // soft guide: retaining more complete context is better when the next
  // sentence ends before the hard limit.
  const boundaries = [...prefix.matchAll(/[。！？；;]|[.!?](?=\s|$)/g)];
  const boundary = boundaries.at(-1)?.index;
  if (boundary !== undefined && boundary + 1 >= Math.floor(DAILY_ITEM_TARGET_CHARS * 0.6)) {
    return `${prefix.slice(0, boundary + 1)}...`;
  }
  const targetPrefix = text.slice(0, DAILY_ITEM_TARGET_CHARS - 3);
  return `${targetPrefix}...`;
}

async function updateDailyFile(outputFile, day, items) {
  if (items.length === 0) return;

  const lines = items.map(
    (item, index) => `  ${index + 1}. ${item.project ? `${item.project}: ` : ""}${item.text}`
  );
  const block = [`<!-- log:${day}:start -->`, ...lines, `<!-- log:${day}:end -->`];

  let raw = "";
  try {
    raw = await fs.readFile(outputFile, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  // Windows editors and PowerShell write a BOM; strip it for parsing and put
  // it back on write so the file keeps the encoding its author chose.
  const hadBom = raw.charCodeAt(0) === 0xfeff;
  const current = hadBom ? raw.slice(1) : raw;
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const fileLines = current ? current.split(/\r?\n/) : [];

  const startMarker = `<!-- log:${day}:start -->`;
  const endMarker = `<!-- log:${day}:end -->`;
  // Pair with the LAST start: an earlier damaged start must not swallow
  // whatever the user wrote between it and our block.
  const startIndex = fileLines.findLastIndex((line) => line.trim() === startMarker);
  const endIndex = fileLines.findIndex(
    (line, index) => index > startIndex && line.trim() === endMarker
  );

  let nextLines;
  if (startIndex !== -1 && endIndex > startIndex) {
    if (endIndex - startIndex + 1 === block.length &&
        block.every((line, index) => line === fileLines[startIndex + index])) return;
    nextLines = [...fileLines.slice(0, startIndex), ...block, ...fileLines.slice(endIndex + 1)];
  } else {
    // Also covers an unpaired marker: never guess its range, just add an
    // intact block. Recording must not stop because one block got damaged;
    // the stray marker stays visible for the user to clean up.
    nextLines = insertDatedBlock(fileLines, day, block);
  }

  const body = nextLines.join(eol).replace(/(\r?\n)*$/, eol);
  const text = hadBom ? "﻿" + body : body;
  await fs.mkdir(path.dirname(outputFile), { recursive: true });
  await writeFileAtomic(outputFile, text);
}

// Where a dated entry stops: markers and indented items belong to it, anything
// else below (headings, comment blocks, separators, todo lists) does not. Both
// marker namespaces count, since at-daily-log may share this file.
const ENTRY_MARKER_RE = /^<!--\s*(?:daily-)?log:\d{4}-\d{2}-\d{2}:(?:start|end)\b/;

function datedSectionEnd(fileLines, dateIndex) {
  let end = dateIndex + 1;
  for (let i = dateIndex + 1; i < fileLines.length; i += 1) {
    const line = fileLines[i];
    if (!line.trim()) continue;
    if (ENTRY_MARKER_RE.test(line.trim()) || /^\s/.test(line)) {
      end = i + 1;
      continue;
    }
    break;
  }
  return end;
}

function insertDatedBlock(fileLines, day, block) {
  const dateLineRe = /^\+ (\d{4}-\d{2}-\d{2})\s*$/;
  const dates = [];
  for (let i = 0; i < fileLines.length; i += 1) {
    const match = fileLines[i].match(dateLineRe);
    if (match) dates.push({ index: i, date: match[1] });
  }

  const existing = dates.find((entry) => entry.date === day);
  if (existing) {
    // The date exists but carries no block of ours yet (user-written, or only
    // at-daily-log's). Append below that date's own lines, never past the
    // notes and todo lists that live further down the file.
    const insertAt = datedSectionEnd(fileLines, existing.index);
    const trailing = fileLines.slice(insertAt);
    const inserted = [...block];
    if (trailing.length > 0 && trailing[0].trim() !== "") inserted.push("");
    return [...fileLines.slice(0, insertAt), ...inserted, ...trailing];
  }

  // Insert a new date at its date-order position; ascending when ambiguous.
  // Falling off the end means this date sorts last, so it goes at the end of
  // the dated section rather than the end of the file: notes, comment blocks
  // and todo lists kept below the log must stay below it.
  const ascending = dates.length < 2 || dates[0].date <= dates[dates.length - 1].date;
  let insertAt =
    dates.length > 0 ? datedSectionEnd(fileLines, dates[dates.length - 1].index) : fileLines.length;
  for (const entry of dates) {
    if (ascending ? entry.date > day : entry.date < day) {
      insertAt = entry.index;
      break;
    }
  }
  const dated = [`+ ${day}`, ...block];
  const before = fileLines.slice(0, insertAt);
  const after = fileLines.slice(insertAt);
  if (before.length > 0 && before[before.length - 1].trim() !== "") before.push("");
  if (after.length > 0 && after[0].trim() !== "") dated.push("");
  return [...before, ...dated, ...after];
}

// ---- Detailed format: one report file per day. ----

const STRINGS = {
  zh: {
    title: (date) => `# AI 日报 - ${date}`,
    updated: (time) => `更新时间: ${time}`,
    overview: "## 今日概览",
    prompts: (n) => `- 请求次数: ${n}`,
    turns: (n) => `- 有效记录数: ${n}`,
    changedFiles: (n) => `- 变更文件数: ${n}`,
    fileOps: (n) => `- 代码操作次数: ${n}`,
    lineChanges: (added, deleted) => `- 总行变更: +${added}/-${deleted}`,
    sessions: "## 会话记录",
    none: "- 无",
    request: "Request",
    outcome: "Outcome",
    changes: "Changes",
    fileLine: (file) => `- ${file.rel} | 变更 ${file.diff} | 操作 ${file.writes + file.edits} 次`,
    noPrompt: "未记录 prompt",
  },
  en: {
    title: (date) => `# AI Log - ${date}`,
    updated: (time) => `Updated: ${time}`,
    overview: "## Overview",
    prompts: (n) => `- Prompts: ${n}`,
    turns: (n) => `- Recorded turns: ${n}`,
    changedFiles: (n) => `- Changed files: ${n}`,
    fileOps: (n) => `- File operations: ${n}`,
    lineChanges: (added, deleted) => `- Line changes: +${added}/-${deleted}`,
    sessions: "## Sessions",
    none: "- none",
    request: "Request",
    outcome: "Outcome",
    changes: "Changes",
    fileLine: (file) => `- ${file.rel} | diff ${file.diff} | ${file.writes + file.edits} ops`,
    noPrompt: "no prompt recorded",
  },
};

async function renderDetailedReport(state, context) {
  const t = STRINGS[context.language] || STRINGS.zh;
  const scopeTurns = collectScopeTurns(state, context.scopeKey);
  const turnEntries = await buildTurnEntries(state, context);
  const changedFiles = new Set(
    turnEntries.flatMap((entry) => entry.files.map((file) => file.rel))
  );
  const fileOps = scopeTurns.reduce(
    (sum, turn) =>
      sum +
      Object.values(turn.files || {}).reduce((s, f) => s + (f.writes || 0) + (f.edits || 0), 0),
    0
  );
  const lineChanges = summarizeLineChanges(turnEntries);

  const lines = [
    t.title(state.date),
    "",
    t.updated(latestSessionTime(state) || "unknown"),
    "",
    t.overview,
    "",
    t.prompts(scopeTurns.length),
    t.turns(turnEntries.length),
    t.changedFiles(changedFiles.size),
    t.fileOps(fileOps),
    t.lineChanges(lineChanges.added, lineChanges.deleted),
    "",
    t.sessions,
    "",
  ];

  if (turnEntries.length === 0) {
    lines.push(t.none);
  } else {
    turnEntries.forEach((entry, index) => {
      lines.push(`- Time: ${entry.first_time} -> ${entry.last_time}`);
      if (entry.project) lines.push(`- Project: ${entry.project}`);
      const requestText = entry.request_text || t.noPrompt;
      const requestFence = fenceFor(requestText);
      lines.push("", t.request, "", `${requestFence}text`, requestText, requestFence);
      if (entry.result_summary) {
        const outcomeFence = fenceFor(entry.result_summary);
        lines.push("", t.outcome, "", `${outcomeFence}text`, entry.result_summary, outcomeFence);
      }
      lines.push("", t.changes, "");
      if (entry.files.length === 0) {
        lines.push(t.none);
      } else {
        for (const file of entry.files) lines.push(t.fileLine(file));
      }
      if (index < turnEntries.length - 1) lines.push("", "---", "");
    });
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}

function latestSessionTime(state) {
  let latest = "";
  for (const session of Object.values(state.sessions)) {
    if (String(session.last_time || "") > latest) latest = String(session.last_time);
  }
  return latest;
}

function orderedSessions(state) {
  return Object.values(state.sessions).sort((a, b) =>
    String(a.first_time || "").localeCompare(String(b.first_time || ""))
  );
}

function collectScopeTurns(state, scopeKey) {
  const turns = [];
  for (const session of orderedSessions(state)) {
    for (const turn of session.turns || []) {
      if (String(turn.scope || "") === scopeKey) turns.push(turn);
    }
  }
  return turns;
}

async function buildTurnEntries(state, context) {
  const entries = [];
  for (const session of orderedSessions(state)) {
    const sessionId = Object.keys(state.sessions).find((key) => state.sessions[key] === session);
    for (const turn of session.turns || []) {
      if (String(turn.scope || "") !== context.scopeKey) continue;
      const files = await buildTurnFileEntries(sessionId, turn, context);
      const requestText = String(turn.request_text || "");
      const resultSummary = String(turn.result_summary || "");
      if (
        files.length === 0 &&
        (!hasSubstantiveTurn(requestText, resultSummary) || isTrivialTurn(requestText, resultSummary))
      ) {
        continue;
      }
      entries.push({
        first_time: turn.first_time,
        last_time: turn.last_time,
        project: turn.project || "",
        request_text: requestText,
        result_summary: resultSummary,
        files,
      });
    }
  }
  entries.sort((a, b) => String(a.first_time || "").localeCompare(String(b.first_time || "")));
  return entries;
}

async function buildTurnFileEntries(sessionId, turn, context) {
  const entries = [];
  const orderedFiles = Object.values(turn.files || {})
    .filter((item) => (item?.writes || 0) + (item?.edits || 0) > 0)
    .sort((a, b) => b.writes + b.edits - (a.writes + a.edits));

  for (const item of orderedFiles) {
    entries.push({
      rel: item.rel,
      writes: item.writes || 0,
      edits: item.edits || 0,
      diff: await getTurnDiffLabel(sessionId, turn.turn_id, item, context),
    });
  }
  return entries;
}

// A code fence longer than any backtick run inside the content, so embedded
// fenced samples cannot terminate the block early.
function fenceFor(text) {
  const runs = String(text).match(/`{3,}/g);
  const length = runs ? Math.max(...runs.map((run) => run.length)) + 1 : 3;
  return "`".repeat(length);
}

// The diff compares the turn's baseline snapshot against the file as it is
// NOW, so when several turns touch one file (a common case) earlier turns
// absorb later changes and the day total double-counts them. Accepted
// approximation, and the docs call it that; exact per-turn numbers would need
// an end-of-turn snapshot per file on top of the baseline one.
async function getTurnDiffLabel(sessionId, turnId, turnFile, context) {
  const baselineKind = turnFile.snapshot_kind || "unknown";
  if (["binary", "large", "unknown"].includes(baselineKind)) return baselineKind;

  const currentExists = await pathExists(turnFile.abs);
  const emptyFilePath = await ensureEmptyFile(context.snapshotsRoot);
  const leftPath =
    baselineKind === "text"
      ? getSnapshotPath(context.snapshotsRoot, buildSnapshotKey(sessionId, turnId), {
          key: process.platform === "win32" ? turnFile.abs.toLowerCase() : turnFile.abs,
          abs: turnFile.abs,
        })
      : emptyFilePath;
  const rightPath = currentExists ? turnFile.abs : emptyFilePath;

  const result = spawnSync(
    "git",
    ["diff", "--no-index", "--numstat", "--no-ext-diff", "--no-textconv", "--", leftPath, rightPath],
    { encoding: "utf8", windowsHide: true }
  );
  if (result.error || ![0, 1].includes(result.status ?? -1)) return "unknown";

  const line = (result.stdout || "").split(/\r?\n/).map((item) => item.trim()).find(Boolean);
  if (!line) return "+0/-0";
  const [added, deleted] = line.split("\t");
  if (added === "-" || deleted === "-") return "binary";
  return `+${Number(added || 0)}/-${Number(deleted || 0)}`;
}

function summarizeLineChanges(turnEntries) {
  const total = { added: 0, deleted: 0 };
  for (const entry of turnEntries) {
    for (const file of entry.files || []) {
      const match = String(file.diff || "").match(/^\+(\d+)\/-(\d+)$/);
      if (!match) continue;
      total.added += Number(match[1]);
      total.deleted += Number(match[2]);
    }
  }
  return total;
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureEmptyFile(snapshotsRoot) {
  const emptyFilePath = path.join(snapshotsRoot, ".empty");
  try {
    await fs.access(emptyFilePath);
  } catch {
    await fs.mkdir(snapshotsRoot, { recursive: true });
    await fs.writeFile(emptyFilePath, "", "utf8");
  }
  return emptyFilePath;
}

// ---- Turn filtering. ----

function hasSubstantiveTurn(requestText, resultSummary) {
  const request = String(requestText || "").trim();
  const outcome = String(resultSummary || "").trim();
  if (outcome.length >= MIN_RESULT_SUMMARY_LENGTH) return true;
  if (request.length >= 32) return true;
  if (/\n/.test(request) && request.length >= 16) return true;
  return false;
}

function isTrivialTurn(requestText, resultSummary) {
  const request = normalizeConversationText(requestText);
  const outcome = normalizeConversationText(resultSummary);
  if (!request && !outcome) return true;

  const shortGreetingPattern =
    /^(hi|hello|hey|yo|test|testing|ping|pong|ok|okay|thanks|thank you|thx|你好|嗨|哈喽|在吗|测试|试试|好的|收到)$/;
  if (shortGreetingPattern.test(request) && outcome.length <= 40) return true;

  if (
    request.length <= 12 &&
    outcome.length <= 40 &&
    !/[一-龥a-z0-9].*[一-龥a-z0-9].*[一-龥a-z0-9]/i.test(request)
  ) {
    return true;
  }
  return false;
}

function normalizeConversationText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\r\n/g, "\n")
    .replace(/[`#>*_-]+/g, " ")
    .replace(/[.!?,，。！？]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function classifyCommand(command) {
  const value = (command || "").toLowerCase();
  if (!value.trim()) return "other";
  if (/(^|\s)(pnpm|npm|yarn|bun|pytest|vitest|jest)\b/.test(value) || /\btest\b/.test(value)) return "test";
  if (/\blint\b/.test(value)) return "lint";
  if (/\btypecheck\b|\btsc\b/.test(value)) return "typecheck";
  if (/\bbuild\b/.test(value)) return "build";
  if (/\bformat\b|\bprettier\b|\bbiome\b/.test(value)) return "format";
  if (/\bgit\b/.test(value)) return "git";
  return "other";
}

// ---- Hook input accessors. ----

function getEventName(input) {
  return firstNonEmpty(input?.hook_event_name, input?.event_name, input?.event, input?.type);
}

function getSessionId(input) {
  return String(firstNonEmpty(input?.session_id, input?.sessionId, input?.conversation_id) || "unknown");
}

function getPromptText(input) {
  return firstNonEmpty(input?.prompt, input?.user_prompt, input?.message, input?.text);
}

function getOutcomeText(input) {
  return firstNonEmpty(
    input?.last_assistant_message,
    input?.assistant_message,
    input?.response,
    input?.output,
    input?.result
  );
}

function getToolName(input) {
  return firstNonEmpty(input?.tool_name, input?.toolName, input?.tool?.name, input?.name);
}

function getToolInput(input) {
  return firstPlainObject(input?.tool_input, input?.toolInput, input?.input, input?.arguments);
}

function getToolFilePath(input) {
  const toolInput = getToolInput(input);
  return firstNonEmpty(toolInput.file_path, toolInput.filePath, toolInput.path, toolInput.target_file);
}

function getShellCommand(input) {
  const toolInput = getToolInput(input);
  return firstNonEmpty(toolInput.command, toolInput.cmd, toolInput.script);
}

// ---- Small helpers. ----

async function writeFileAtomic(file, text) {
  try {
    await replaceFileFrom(CACHE_ROOT, file, text);
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
    // An atomic rename must stay on the destination filesystem.
    await replaceFileFrom(path.dirname(file), file, text);
  }
}

async function replaceFileFrom(directory, file, text) {
  const temp = path.join(directory, `.log-write-${randomUUID()}.tmp`);
  const handle = await fs.open(temp, "wx");
  try {
    try {
      await handle.writeFile(text, "utf8");
    } finally {
      await handle.close();
    }
    // Windows handles can briefly prevent replacing the destination.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(temp, file);
        return;
      } catch (error) {
        if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(error?.code)) throw error;
        await sleep(20 * (attempt + 1));
      }
    }
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

function excerptMultiline(text, limit) {
  const value = String(text || "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 3))}...`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function firstNonEmpty(...values) {
  return values.find((value) => typeof value === "string" && value.trim()) || "";
}

function firstPlainObject(...values) {
  return values.find((value) => isPlainObject(value)) || {};
}

function normalizePath(value) {
  return String(value || "").replace(/\\/g, "/");
}

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function stripBom(text) {
  return String(text || "").replace(/^\uFEFF/, "");
}

function simpleHash(input) {
  let hash = 0;
  const text = String(input || "");
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function formatLocalDate(date) {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatLocalDateTime(date) {
  const hours = `${date.getHours()}`.padStart(2, "0");
  const minutes = `${date.getMinutes()}`.padStart(2, "0");
  const seconds = `${date.getSeconds()}`.padStart(2, "0");
  return `${formatLocalDate(date)} ${hours}:${minutes}:${seconds}`;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

main().catch((error) => {
  console.error(`[agent-tools log] ${error.stack || error.message}`);
  process.exit(0);
});
