import fs from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { readZcodeModelUsage } from "./zcode-session.mjs";
import { formatOutputSpeed } from "./output-speed-format.mjs";

export { formatOutputSpeed };

export function withOutputSpeed(text, speed) {
  return [text, speed].filter(Boolean).join(" | ");
}

function transcriptTail(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    // A repaint or hook must never scan an unbounded conversation history.
    const start = Math.max(0, size - 1024 * 1024);
    const buffer = Buffer.alloc(size - start);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytes).toString("utf8").split("\n");
    if (start) lines.shift();
    return lines.flatMap((line) => {
      try { const entry = JSON.parse(line); return entry ? [entry] : []; } catch { return []; }
    });
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function codexTranscriptUsage(file) {
  let inputTime, response, lastTotal, lastResponseId, turnId, rateLimits, speed = "";
  function finish(tokens, end) {
    speed = formatOutputSpeed(tokens, end - response?.start);
    inputTime = Math.max(inputTime ?? -Infinity, end);
    response = undefined;
  }
  for (const entry of transcriptTail(file)) {
    const payload = entry.payload;
    if (!payload) continue;
    const timestamp = Date.parse(entry.timestamp);
    if (entry.type === "response_item") {
      if ((payload.type === "message" && payload.role === "user") ||
          payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
        // Tool results are inputs to the next request, never model output time.
        inputTime = timestamp;
      } else if ((payload.type === "message" && payload.role === "assistant") ||
          ["reasoning", "function_call", "custom_tool_call", "web_search_call"].includes(payload.type)) {
        response ??= { start: inputTime };
        response.end = timestamp;
      }
      continue;
    }
    if (entry.type === "token_usage_record") {
      if (turnId && payload.turn_id && payload.turn_id !== turnId) continue;
      if (payload.response_id && payload.response_id === lastResponseId) continue;
      // Written when the API response finishes, before tool results. A later
      // token_count event can arrive only after a long-running tool completes.
      finish(payload.usage?.output_tokens, timestamp);
      lastResponseId = payload.response_id;
      continue;
    }
    if (entry.type !== "event_msg") continue;
    if (payload.type === "task_started") {
      inputTime = timestamp;
      turnId = payload.turn_id;
      response = undefined;
    } else if (payload.type === "user_message") {
      inputTime = timestamp;
    } else if (payload.type === "token_count") {
      if (payload.rate_limits?.limit_id === "codex") rateLimits = payload.rate_limits;
      const next = payload.info?.total_token_usage?.output_tokens;
      const last = payload.info?.last_token_usage?.output_tokens;
      if (!Number.isFinite(next) || next < 0 || next === lastTotal) continue;
      const tokens = last !== undefined ? last :
        lastTotal !== undefined && next >= lastTotal ? next - lastTotal : undefined;
      lastTotal = next;
      if (response) finish(tokens, response.end);
    } else if (payload.type === "turn_aborted") {
      inputTime = response = undefined;
      speed = "";
    }
  }
  return { speed, rateLimits };
}

export function codexOutputSpeed(file) {
  return codexTranscriptUsage(file).speed;
}

export function zcodeOutputSpeed(options = {}) {
  const row = readZcodeModelUsage(options);
  if (!row || row.status !== "completed" || row.retry_count !== 0 || row.tool_call_count !== 0 ||
      row.cancelled_by_user !== 0 || !Number.isSafeInteger(row.output_tokens) || row.output_tokens <= 0 ||
      !Number.isSafeInteger(row.started_at) || !Number.isSafeInteger(row.first_token_at) ||
      !Number.isSafeInteger(row.completed_at) || row.first_token_at < row.started_at) return "";
  // ZCode's first_token_at covers text/reasoning, not tool arguments. A row
  // containing tools or retries cannot isolate one complete output interval.
  return formatOutputSpeed(row.output_tokens, row.completed_at - row.first_token_at);
}

export function codexTranscriptPath(sessionId, agentHome) {
  if (!sessionId) return undefined;
  const root = join(agentHome || process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
  try {
    const name = fs.readdirSync(root, { recursive: true }).find((file) => file.endsWith(`-${sessionId}.jsonl`));
    return name && join(root, name);
  } catch { return undefined; }
}

export function copilotOutputSpeed(file) {
  const events = transcriptTail(file);
  const index = events.findLastIndex((entry) => entry.type === "assistant.message");
  const message = events[index]?.data;
  if (!message?.apiCallId || !message.model || message.parentAgentTaskId) return "";
  const usage = events.slice(0, index).findLast((entry) =>
    entry.type === "session.usage_record" && entry.data?.usage?.apiCallId === message.apiCallId
  )?.data.usage;
  if (usage?.interactionType !== "conversation-agent" || usage.model !== message.model ||
      !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens <= 0 ||
      !Number.isFinite(usage.outputTtftMs) || usage.outputTtftMs < 0 || !Number.isFinite(usage.duration)) return "";
  // Copilot may only record output tokens in the usage event.
  if (message.outputTokens != null && message.outputTokens !== usage.outputTokens) return "";
  return formatOutputSpeed(usage.outputTokens, usage.duration - usage.outputTtftMs);
}

export function qwenOutputSpeed(file, sessionId) {
  const events = transcriptTail(file);
  const index = events.findLastIndex((entry) => entry.sessionId === sessionId && entry.type === "assistant");
  const message = events[index];
  const tokens = message?.usageMetadata?.candidatesTokenCount;
  if (!(tokens > 0) || !message.model) return "";
  for (let i = index - 1; i >= 0; i--) {
    const entry = events[i];
    if (entry.sessionId !== sessionId) continue;
    if (["user", "assistant", "tool_result"].includes(entry.type)) break;
    if (entry.subtype !== "ui_telemetry") continue;
    const response = entry.systemPayload?.uiEvent;
    if (response?.["event.name"] === "qwen-code.api_response" && !response.subagent_id && !response.subagent_name &&
        response.status_code === 200 && response.model === message.model && response.output_token_count === tokens) {
      return formatOutputSpeed(tokens, response.generation_ms);
    }
  }
  return "";
}

export function grokOutputSpeed({ transcript_path: file, session_id: sessionId }) {
  if (typeof file !== "string" || !file || typeof sessionId !== "string" || !sessionId) return "";
  const events = transcriptTail(file).flatMap(({ params }) => params?.sessionId === sessionId ? [params] : []);
  const index = events.findLastIndex(({ update }) => update?.sessionUpdate === "turn_completed");
  const turn = events[index]?.update;
  const tokens = turn?.usage?.outputTokens;
  // Grok records token counts per turn. Use them only when they cover one model response.
  if (!turn?.prompt_id || turn.stop_reason !== "end_turn" || turn.usage?.modelCalls !== 1 ||
      !Number.isSafeInteger(tokens) || tokens <= 0) return "";

  let start;
  let end;
  for (let i = index - 1; i >= 0; i--) {
    const { update, _meta: meta } = events[i];
    if (update?.sessionUpdate === "turn_completed") break;
    if (meta?.promptId !== turn.prompt_id ||
        !["agent_message_chunk", "agent_thought_chunk"].includes(update?.sessionUpdate)) continue;
    const { streamStartMs, agentTimestampMs } = meta;
    if (!Number.isSafeInteger(streamStartMs) || streamStartMs <= 0 ||
        !Number.isSafeInteger(agentTimestampMs) || agentTimestampMs < streamStartMs ||
        (start !== undefined && start !== streamStartMs)) return "";
    start = streamStartMs;
    end = Math.max(end ?? start, agentTimestampMs);
  }
  return formatOutputSpeed(tokens, end - start);
}

export function agentOutputSpeed(agent, { transcriptPath, cwd, sessionId, turnId, agentHome } = {}) {
  try {
    if (agent === "zcode") return zcodeOutputSpeed({ sessionId, turnId, cwd });
    cwd ??= process.cwd();
    if (!transcriptPath && agent === "claude") {
      const project = join(agentHome || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      transcriptPath = fs.readdirSync(project).filter((name) => name.endsWith(".jsonl"))
        .filter((name) => !sessionId || name === `${sessionId}.jsonl`)
        .map((name) => ({ file: join(project, name), mtime: fs.statSync(join(project, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)[0]?.file;
    } else if (!transcriptPath && agent === "codex") {
      transcriptPath = codexTranscriptPath(sessionId ?? process.env.CODEX_THREAD_ID, agentHome);
    }
    if (!transcriptPath) return "";
    return agent === "claude" ? claudeOutputSpeed({ transcript_path: transcriptPath }) :
      agent === "codex" ? codexOutputSpeed(transcriptPath) : "";
  } catch { return ""; }
}

function claudeResponses(file) {
  let requestStart;
  let response;
  const responses = new Map();
  const ids = new Set();
  for (const entry of transcriptTail(file)) {
    if (entry.type === "progress" && entry.data?.type === "agent_progress") {
      ids.add(`agent-progress:${entry.uuid || entry.timestamp}`);
    }
    if (entry.type === "assistant" && typeof entry.message?.id === "string" && entry.message.id) {
      // Sidechain responses also consume cumulative API time. Keep their IDs
      // for pairing checks, without using their tokens for the main display.
      ids.add(entry.message.id);
    }
    if (entry.isSidechain) continue;
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      requestStart = undefined;
      response = undefined;
      responses.clear();
      ids.clear();
      continue;
    }
    const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (entry.type === "user") {
      requestStart = Number.isFinite(timestamp) ? timestamp : undefined;
    } else if (entry.type === "assistant") {
      const id = entry.message?.id;
      const tokens = entry.message?.usage?.output_tokens;
      if (typeof id !== "string" || !id || !Number.isFinite(timestamp) ||
          !Number.isFinite(tokens) || tokens < 0) continue;
      const previous = responses.get(id);
      if (previous) {
        // Content blocks may repeat an older response between newer records.
        if (tokens >= previous.tokens) previous.usage = entry.message.usage;
        previous.tokens = Math.max(previous.tokens, tokens);
        previous.end = Math.max(previous.end, timestamp);
      } else {
        response = { id, tokens, start: requestStart, end: timestamp, usage: entry.message.usage };
        responses.set(id, response);
        requestStart = undefined;
      }
    }
  }
  return { response, ids: [...ids] };
}

function matchesClaudeUsage(response, usage) {
  return Number.isFinite(usage?.output_tokens) && usage.output_tokens === response.tokens &&
    ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
      .every((key) => (usage[key] ?? 0) === (response.usage[key] ?? 0));
}

function claudeApiSpeed(data, { response, ids }, cacheDir) {
  const key = createHash("sha256").update(resolve(data.transcript_path)).digest("hex");
  const file = join(cacheDir, `${key}.json`);
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Number.isFinite(state?.apiMs) || state.apiMs < 0 ||
        !(state.lastSeenId === null || typeof state.lastSeenId === "string")) state = undefined;
  } catch { /* No baseline yet, or an unreadable cache. */ }

  const apiMs = data.cost?.total_api_duration_ms;
  if (apiMs !== undefined && (!Number.isFinite(apiMs) || apiMs < 0)) return "";
  if (Number.isFinite(apiMs) && apiMs >= 0) {
    let next;
    if (!state || apiMs < state.apiMs) {
      next = { apiMs, lastSeenId: ids.at(-1) ?? null, measured: null };
    } else if (apiMs > state.apiMs) {
      const index = ids.indexOf(state.lastSeenId);
      const added = index >= 0 ? ids.slice(index + 1) :
        state.lastSeenId === null && state.apiMs === 0 ? ids : [];
      const deltaMs = apiMs - state.apiMs;
      const wallMs = response?.end - response?.start;
      let measured = state.measured;
      // A missed repaint can span several requests, compaction, or subagents.
      // Only pair one new response with matching payload usage. API time beyond
      // its whole transcript span also belongs to more than this request.
      if (response && added.length === 1 && added[0] === response.id &&
          matchesClaudeUsage(response, data.context_window?.current_usage) &&
          (!Number.isFinite(wallMs) || (wallMs > 0 && deltaMs <= wallMs))) {
        measured = { id: response.id, tokens: response.tokens, durationMs: deltaMs };
      }
      next = { apiMs, lastSeenId: ids.at(-1) ?? null, measured };
    }
    if (next) {
      state = next;
      const temp = `${file}.${process.pid}.tmp`;
      try {
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
        fs.renameSync(temp, file);
      } catch { /* A read-only cache must not interrupt the status line. */ }
      finally {
        try { fs.unlinkSync(temp); } catch { /* Already renamed or never created. */ }
      }
    }
  }
  const measured = state?.measured;
  return response && measured?.id === response.id && measured.tokens === response.tokens
    ? formatOutputSpeed(measured.tokens, measured.durationMs) : "";
}

export function claudeOutputSpeed(data, { cacheDir = join(
  process.env.AGENT_TOOLS_HOME || join(homedir(), ".agent-tools"), "cache", "claude-output-speed"
) } = {}) {
  if (typeof data?.transcript_path !== "string" || !data.transcript_path) return "";
  const parsed = claudeResponses(data.transcript_path);
  const native = claudeApiSpeed(data, parsed, cacheDir);
  return native || (parsed.response
    ? formatOutputSpeed(parsed.response.tokens, parsed.response.end - parsed.response.start) : "");
}
