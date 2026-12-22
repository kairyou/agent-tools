import { createHash, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const MODEL = "claude-sonnet-4-6";
const MAX_FINDINGS = 10;
const REVIEW = `/code-review high --max-findings ${MAX_FINDINGS}`;
const COMMANDS = [REVIEW, `${REVIEW} --fix`, "/simplify"];
const SELECTION = { effort: "high", agentAvailable: true, hostReporting: false, maxFindings: MAX_FINDINGS };
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

function commandText(request, command) {
  const names = new Set(request.tools?.map(({ name }) => name));
  if (request.model !== MODEL || !names.has("Agent") || names.has("ReportFindings")) {
    throw new Error(`Unexpected model or tool selection for ${command}`);
  }
  const last = request.messages?.at(-1);
  const content = typeof last?.content === "string" ? last.content : last?.content?.at(-1)?.text;
  const text = typeof content === "string" ? content.replace(/\r\n/g, "\n").trim() : "";
  if (last?.role !== "user" || !text || !/^## Phase 0\b/m.test(text) || text.startsWith("<system-reminder>")) {
    throw new Error(`Missing expanded command for ${command}`);
  }
  return text;
}

export function extractRuntimeSkills(requests) {
  if (requests.length !== COMMANDS.length) throw new Error("Incomplete Claude runtime capture");
  const [review, withFix, simplify] = COMMANDS.map((command, index) => commandText(requests[index], command));
  const outputSections = review.split(/\n(?=## Output(?: format)?[ \t]*\n)/i);
  const output = outputSections[1];
  const plain = output?.replace(/[*_`]/g, "").replace(/\s+/g, " ");
  const limit = plain?.match(/\b(?:at most|up to|no more than|(?:a )?maximum of) (\d+) (?:objects|findings|items)\b/i);
  if (!/^`high effort\b/i.test(review) || outputSections.length !== 2 ||
      !/^```json[ \t]*\n/im.test(output) || Number(limit?.[1]) !== SELECTION.maxFindings) {
    throw new Error("Unexpected output contract in Claude runtime review");
  }
  const fixes = withFix.startsWith(`${review}\n`) ? withFix.slice(review.length).trim() : "";
  if (!/^## Applying fixes \(--fix\)\n/.test(fixes)) throw new Error("Unexpected --fix branch in Claude runtime review");
  if (!/^`\/simplify\b/.test(simplify) || !/^### Altitude\b/m.test(simplify)) {
    throw new Error("Unexpected Claude runtime simplify variant");
  }
  const texts = Object.entries({ review, output, fixes, simplify }).map(([name, text]) =>
    [name, { text, sha256: createHash("sha256").update(text).digest("hex") }]);
  return { selection: SELECTION, texts: Object.fromEntries(texts) };
}

function runtimeEnvironment(directory, profile) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|systemdrive|windir|comspec|programfiles|programdata)$/i.test(key)));
  return {
    ...env, HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, CLAUDE_CONFIG_DIR: profile,
    TMP: directory, TEMP: directory, TMPDIR: directory, LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(profile, "gitconfig"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
  };
}

function initializeFixture(directory, env) {
  const cwd = path.join(directory, "fixture");
  const git = (...args) => execFileSync("git", args, { cwd, env, windowsHide: true, stdio: "pipe" });
  fs.mkdirSync(cwd);
  git("init", "-q", "-b", "main");
  const file = path.join(cwd, "fixture.txt");
  fs.writeFileSync(file, "before\n", "utf8");
  git("add", "fixture.txt");
  git("-c", "user.name=Skill Sync", "-c", "user.email=skill-sync@example.invalid", "commit", "-qm", "Fixture");
  fs.writeFileSync(file, "after\n", "utf8");
  return cwd;
}

function sendMockResponse(res, model, stream) {
  const text = "Local skill sync fixture.";
  const usage = { input_tokens: 100, output_tokens: 0 };
  const message = { id: "msg_skill_sync_fixture", type: "message", role: "assistant", model, content: [],
    stop_reason: null, stop_sequence: null, usage };
  if (!stream) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      ...message, content: [{ type: "text", text }], stop_reason: "end_turn", usage: { ...usage, output_tokens: 4 },
    }));
    return;
  }

  const events = [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "Content-Type": "text/event-stream" })
    .end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

async function captureRuntimeRequests(executable, directory) {
  const profile = path.join(directory, "profile");
  fs.mkdirSync(profile);
  const env = runtimeEnvironment(directory, profile);
  const cwd = initializeFixture(directory, env);
  const apiKey = `sk-ant-skill-sync-${randomBytes(16).toString("hex")}`;
  let captured;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers["x-api-key"] !== apiKey) return res.writeHead(401).end();
    const route = new URL(req.url, "http://127.0.0.1").pathname;
    if (route === "/v1/messages/count_tokens") return res.writeHead(200, { "Content-Type": "application/json" }).end('{"input_tokens":100}');
    if (route !== "/v1/messages") return res.writeHead(404).end();
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      captured.push(payload);
      sendMockResponse(res, payload.model, payload.stream);
    } catch {
      res.writeHead(400).end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
    env.ANTHROPIC_API_KEY = apiKey;
    const requests = [];
    for (const command of COMMANDS) {
      captured = [];
      try {
        const { stdout } = await run(executable, ["-p", "--setting-sources", "", "--disallowedTools", "ReportFindings", "--strict-mcp-config",
          "--no-session-persistence", "--output-format", "json", "--model", MODEL, command],
          { cwd, env, timeout: TIMEOUT_MS, maxBuffer: MAX_REQUEST_BYTES, windowsHide: true });
        if (JSON.parse(stdout).is_error !== false) throw new Error("Claude reported an error");
        if (captured.length !== 1) throw new Error(`expected one model request, received ${captured.length}`);
      } catch (error) {
        const reason = error.killed ? "timed out" : error.cmd ? `Claude exited (${error.code})` : error.message;
        throw new Error(`Local Claude capture failed for ${command}: ${reason}`);
      }
      requests.push(captured[0]);
    }
    return requests;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function captureRuntimeSkills(executable, directory) {
  const requests = await captureRuntimeRequests(executable, directory);
  const content = extractRuntimeSkills(requests);
  if (Object.values(content.texts).some(({ text }) =>
    text.replaceAll("\\", "/").includes(directory.replaceAll("\\", "/")))) {
    throw new Error("Claude runtime prompt contains the temporary fixture path");
  }
  return {
    capture: { method: "loopback-api", model: MODEL, commands: COMMANDS },
    ...content,
  };
}
