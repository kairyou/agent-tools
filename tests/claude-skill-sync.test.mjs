import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import { CURRENT_FILE, ROOT, readJson, sha256, compareSnapshots, discoverLatestVersion, writePending } from "../tools/claude-skill-sync/lib.mjs";
import { renderSkills } from "../tools/claude-skill-sync/render.mjs";
import { SKILLS } from "../tools/claude-skill-sync/manifest.mjs";
import { extractRuntimeSkills } from "../tools/claude-skill-sync/runtime.mjs";

test("official snapshot reproduces both installable skills offline", () => {
  const snapshot = readJson(CURRENT_FILE);
  assert.equal(snapshot.source.version, snapshot.claudeCodeVersion);
  assert.match(snapshot.source.package, /^@anthropic-ai\/claude-code-(?:linux|darwin|win32)-(?:x64|arm64)$/);
  for (const [name, text] of Object.entries(renderSkills(snapshot))) {
    assert.equal(fs.readFileSync(path.join(ROOT, SKILLS[name].target), "utf8"), text);
  }
});

test("portable output and opt-in fixes retain their behavior", () => {
  const review = renderSkills(readJson(CURRENT_FILE))["at-review"];
  assert.match(review, /main agent's final answer is a Markdown report/);
  assert.match(review, /Only when `--json` was explicitly passed/);
  assert.match(review, /Only apply anything when `--fix` was passed/);
  assert.match(review, /AGENTS\.md or CLAUDE\.md/);
  assert.match(review, /host-specific reporting tool/);
  assert.match(review, /^## Phase 0\b/m);
  assert.doesNotMatch(review, /ReportFindings|\bThen Read\b|\bGrep\b|\$\{/);
});

test("adapt the branch base without replacing nearby upstream instructions", () => {
  const snapshot = readJson(CURRENT_FILE);
  for (const name of ["review", "simplify"]) {
    const section = snapshot.texts[name];
    section.text = section.text.replace(/^## Phase 0[^\n]*\n\n[\s\S]*?(?=\n\n)/m, "$& Keep this upstream sentence.");
    section.sha256 = sha256(section.text);
  }
  for (const skill of Object.values(renderSkills(snapshot))) {
    assert.match(skill, /upstream\/main/);
    assert.match(skill, /git diff <base>\.\.\.HEAD/);
    assert.doesNotMatch(skill, /git diff (?:"?@\{upstream\}|origin\/HEAD|main)\.\.\.|git diff HEAD~1/);
    assert.match(skill, /Keep this upstream sentence\./);
    assert.match(skill, /git diff HEAD`/);
  }
});

test("review separates severity scales, removes the JSON target and limits fixes by cause", () => {
  const snapshot = readJson(CURRENT_FILE);
  const review = renderSkills(snapshot)["at-review"];
  assert.match(review, /Use the selected format's severity labels and ordering/);
  assert.match(review, /High\|Medium\|Low/);
  const schema = snapshot.texts.output.text.match(/```json[\s\S]*?```/i)[0];
  assert.ok(review.includes(schema));
  assert.doesNotMatch(review, /at least \d+ findings|whatever its kind or severity/);
  assert.match(review, /introduced, worsened or re-exposed/);
  assert.match(review, /Report other pre-existing issues without editing them/);
});

test("an ambiguous count target cannot silently remove JSON requirements", () => {
  const snapshot = readJson(CURRENT_FILE);
  for (const name of ["review", "output"]) {
    const section = snapshot.texts[name];
    section.text += "\n\nReport at least 3 findings\nand at most 10 findings.";
    section.sha256 = sha256(section.text);
  }
  assert.throws(() => renderSkills(snapshot), /Unexpected minimum/);
});

test("hosted review target guidance stays read-only and supports private-host fallbacks", () => {
  const reference = fs.readFileSync(
    path.join(ROOT, "skills/workflow/at-review/references/review-targets.md"),
    "utf8"
  );
  assert.match(reference, /GitHub commonly exposes/);
  assert.match(reference, /GitLab commonly exposes/);
  assert.match(reference, /pasted\s+private URL does not grant access/);
  assert.match(reference, /Do not comment, approve, merge/);
  assert.match(reference, /Do not run checkout commands/);
  assert.match(reference, /Do not guess that the default branch/);
});


test("official prose changes trigger review and reach generated skills", () => {
  const current = readJson(CURRENT_FILE);
  for (const name of ["review", "fixes", "simplify"]) {
    const pending = structuredClone(current);
    pending.texts[name].text += "\n\nNew upstream instruction.";
    pending.texts[name].sha256 = sha256(pending.texts[name].text);
    assert.deepEqual(compareSnapshots(current, pending).map((entry) => entry.name), [name]);
    assert.match(renderSkills(pending)[name === "simplify" ? "at-simplify" : "at-review"], /New upstream instruction/);
  }
  const pending = structuredClone(current);
  const output = current.texts.output.text;
  pending.texts.output.text += "\nNew output instruction.";
  pending.texts.review.text = pending.texts.review.text.replace(output, pending.texts.output.text);
  for (const name of ["review", "output"]) pending.texts[name].sha256 = sha256(pending.texts[name].text);
  assert.match(renderSkills(pending)["at-review"], /New output instruction/);
});

test("unchanged content does not create version-only updates", () => {
  const current = readJson(CURRENT_FILE);
  const pending = structuredClone(current);
  pending.claudeCodeVersion = pending.source.version = "9.9.9";
  pending.source.bundleSha256 = "changed";
  assert.deepEqual(compareSnapshots(current, pending), []);
});

test("a successful unchanged fetch removes an older candidate without changing the accepted snapshot", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "skill-pending-test-"));
  try {
    const current = readJson(CURRENT_FILE);
    const accepted = JSON.stringify(current);
    fs.writeFileSync(path.join(directory, "current.json"), accepted);
    const changed = structuredClone(current);
    changed.texts.review.text += " changed";
    changed.texts.review.sha256 = sha256(changed.texts.review.text);
    assert.equal(writePending(changed, directory).wrote, true);
    assert.ok(fs.existsSync(path.join(directory, "pending.json")));
    assert.equal(writePending(current, directory).wrote, false);
    assert.ok(!fs.existsSync(path.join(directory, "pending.json")));
    assert.ok(!fs.existsSync(path.join(directory, "pending-report.md")));
    assert.equal(fs.readFileSync(path.join(directory, "current.json"), "utf8"), accepted);
  } finally {
    const relative = path.relative(os.tmpdir(), directory);
    assert.ok(!path.isAbsolute(relative) && relative.startsWith("skill-pending-test-") && !relative.includes(path.sep));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("invalid content and ambiguous output cannot generate a candidate", () => {
  for (const mutate of [
    (s) => { s.source.version = "0.0.0"; },
    (s) => { delete s.texts.fixes; },
    (s) => { s.texts.review.text += "unverified"; },
    (s) => { s.texts.review.text += s.texts.output.text; s.texts.review.sha256 = sha256(s.texts.review.text); },
  ]) {
    const snapshot = readJson(CURRENT_FILE); mutate(snapshot);
    assert.throws(() => renderSkills(snapshot), /mismatch|Invalid official content|exactly once/);
  }
});

test("version discovery uses npm directly and rejects invalid metadata", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      assert.equal(String(url), "https://registry.npmjs.org/@anthropic-ai/claude-code/latest");
      return new Response(JSON.stringify({ version: "9.9.9" }));
    };
    assert.equal(await discoverLatestVersion(), "9.9.9");
    globalThis.fetch = async () => new Response(JSON.stringify({ version: "invalid" }));
    await assert.rejects(discoverLatestVersion, /invalid Claude Code version/);
  } finally { globalThis.fetch = originalFetch; }
});

test("runtime command capture keeps Markdown as the default and JSON and fixes opt-in", () => {
  const output = '## Output\n\nReturn at most 10 findings.\n\n```json\n[]\n```\n\n- Important findings.\n- Minor findings.';
  const review = '`high effort`\n\n## Phase 0\n\nInspect the diff. Then Read the enclosing function (Grep for the symbol).\n' +
    'Three forms need permission, so\nnever write them: commands grouped in parentheses.\n' +
    'The user-level ~/.claude/CLAUDE.md\ngoverns too, but take it only from your context.\n\n## Phase 2 - Dedup only\n\n' + output;
  const fixes = '## Applying fixes (--fix)\n\nThe `--fix` flag was passed. Apply the findings.';
  const simplify = '`/simplify fixture`\n\n## Phase 0\n\nLaunch **4 independent review agents** via the Agent tool, all in a\n' +
    'single message so they run concurrently. Pass each agent the diff and one of the four angles below.\n\n' +
    'Grep shared/utility modules.\n\n### Altitude\n\nReview abstraction boundaries.\n\n' +
    'Wait for all four agents to complete, dedup findings.';
  const request = (text) => ({
    model: "claude-sonnet-4-6", tools: [{ name: "Agent" }],
    messages: [{ role: "user", content: [
      { type: "text", text: "<system-reminder>Fixture context</system-reminder>" },
      { type: "text", text: text + "\n" },
    ] }],
  });
  const captured = [request(review), request(`${review}\n\n${fixes}`), request(simplify)];
  const alternative = review.replace("## Output\n\nReturn at most 10", "## Output format\n\nReturn up to\n**10**");
  const capture = (text) => extractRuntimeSkills([request(text), request(text + "\n\n" + fixes), request(simplify)]);
  assert.match(capture(alternative).texts.output.text, /Return up to/);
  assert.throws(() => capture(alternative.replace("**10**", "**20**")), /Unexpected output contract/);
  const value = extractRuntimeSkills(captured);
  assert.deepEqual(Object.fromEntries(Object.entries(value.texts).map(([name, section]) => [name, section.text])),
    { review, output, fixes, simplify });
  const current = readJson(CURRENT_FILE);
  const rendered = renderSkills({ ...current, ...value });
  assert.match(rendered["at-review"], /Markdown report[\s\S]*Only when `--json` was explicitly passed[\s\S]*Only apply anything when `--fix` was passed/);
  assert.match(rendered["at-review"], /If no findings remain, write exactly "No findings\."/);
  assert.match(rendered["at-review"], /^- Important findings\.\n- Minor findings\.$/m);
  assert.match(rendered["at-review"], /Then read the enclosing function \(search for the symbol\)/);
  assert.match(rendered["at-review"], /Do not construct a diff command using any of these forms:.*commands grouped in parentheses/);
  assert.doesNotMatch(rendered["at-review"], /\bThen Read\b|\bGrep\b|ReportFindings/);
  assert.match(rendered["at-review"], /The current agent's user-level instruction file governs too/);
  assert.match(rendered["at-simplify"], /Launch \*\*4 independent review agents\*\* concurrently in one message\.\nGive each agent/);
  assert.doesNotMatch(rendered["at-simplify"], /delegation is unavailable|When delegation is available/);
  assert.match(rendered["at-simplify"], /After all review angles are complete, deduplicate findings/);
  assert.match(rendered["at-simplify"], /search shared\/utility modules/);
  assert.doesNotMatch(rendered["at-simplify"], /Fixture context|\bGrep\b|Wait for all four agents/);
  assert.throws(() => extractRuntimeSkills([captured[0], request(review), captured[2]]), /--fix branch/);
  captured[2].tools.push({ name: "ReportFindings" });
  assert.throws(() => extractRuntimeSkills(captured), /Unexpected model or tool selection/);
});

test("portable rendering tolerates upstream tool and wording changes", () => {
  const snapshot = readJson(CURRENT_FILE);
  const future = structuredClone(snapshot);
  future.texts.review.text = future.texts.review.text
    .replaceAll("ReportFindings", "PublishReview")
    .replaceAll("Then Read", "THEN READ")
    .replaceAll("Grep", "grep")
    .replace("repo-root CLAUDE.md", "repo-root CLAUDE.local.md");
  future.texts.output.text = future.texts.output.text.replaceAll("ReportFindings", "PublishReview");
  future.texts.simplify.text = future.texts.simplify.text
    .replace("Run `git diff @{upstream}...HEAD`", 'Run\n`git diff "@{upstream}...HEAD"`')
    .replace("4 independent review agents", "6 independent review agents")
    .replace("four agents to complete, dedup findings", "6 agents to complete, dedup findings");
  for (const name of ["review", "output"]) {
    const section = future.texts[name];
    section.text += "\n\nAim for at least\n7 findings. If fewer genuine findings exist, include confidence levels.";
  }
  for (const section of Object.values(future.texts)) section.sha256 = sha256(section.text);

  const rendered = renderSkills(future);
  assert.doesNotMatch(rendered["at-review"], /at least\s+7 findings/);
  assert.match(rendered["at-review"], /If fewer genuine findings exist, include confidence levels/);
  assert.match(rendered["at-simplify"], /git diff <base>\.\.\.HEAD/);
  assert.match(rendered["at-review"], /Then read the enclosing function/);
  assert.match(rendered["at-review"], /search for the symbol/);
  assert.match(rendered["at-review"], /host-specific reporting tool/);
  assert.match(rendered["at-review"], /AGENTS\.md or CLAUDE\.local\.md/);
  assert.doesNotMatch(rendered["at-review"], /PublishReview|THEN READ|\bgrep\b/);
  assert.match(rendered["at-review"], /If no findings remain, write exactly "No findings\."/);
  assert.match(rendered["at-simplify"], /Launch \*\*6 independent review agents\*\* concurrently in one message/);
  assert.match(rendered["at-simplify"], /After all review angles are complete, deduplicate findings/);
});
