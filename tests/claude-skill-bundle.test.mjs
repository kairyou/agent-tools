import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { extractOfficialSkills, SourceLessBundleError } from "../tools/claude-skill-sync/bundle.mjs";
import { fetchOfficialSnapshot, OFFICIAL_PACKAGE } from "../tools/claude-skill-sync/official.mjs";

const fixture = fs.readFileSync(new URL("./fixtures/claude-skill-bundle.txt", import.meta.url), "utf8")
  .replace("// MODULE", "\0");
const extract = (text = fixture) => extractOfficialSkills(Buffer.from(text));
const digest = (value, algorithm = "sha256", encoding = "hex") => createHash(algorithm).update(value).digest(encoding);

test("official command graph selects high effort, Agent, JSON, and fixes without runtime execution", () => {
  const result = extract();
  assert.deepEqual(result.selection, { effort: "high", agentAvailable: true, hostReporting: false, maxFindings: 10 });
  assert.match(result.texts.review.text, /High review via the Agent tool/);
  assert.match(result.texts.output.text, /10 findings/);
  assert.match(result.texts.fixes.text, /Summarize fixes/);
  assert.match(result.texts.simplify.text, /Reuse original/);
  assert.doesNotMatch(JSON.stringify(result.texts), /Wrong|Runtime must not execute/);
});

test("official object parameters resolve defaults and explicitly supplied values", () => {
  const changed = fixture
    .replace("const output=(limit)=>", 'const output=(limit,{severity: label = limit === 10 ? "default" : "other"} = {})=>')
    .replace("Do not call ${Report}.", "Severity: ${label}. Do not call ${Report}.")
    .replace("${format(limit)}", '${format(limit,{severity:"explicit"})}');
  const result = extract(changed);
  assert.match(result.texts.output.text, /Severity: default\./);
  assert.match(result.texts.review.text, /Severity: explicit\./);
  assert.throws(() => extract(changed.replace("severity: label", '["severity"]: label')), /Unsupported official object parameter property/);
  assert.throws(() => extract(changed.replace("label = limit === 10", "label = label === 10")), /Uninitialized official function parameter/);
});

test("official object spread copies static properties in order", () => {
  const changed = fixture.replace('reuse="Reuse original"',
    'reuse=({text:"first",...{text:"spread"},...{other:"unused"},text:"last"}).text');
  assert.match(extract(changed).texts.simplify.text, /last/);
  assert.match(extract(changed.replace(',text:"last"', "")).texts.simplify.text, /spread/);
  assert.throws(() => extract(changed.replace('...{text:"spread"}', '..."spread"')), /Official object spread requires a static object/);
});

const reportingModeFixture = fixture.replace("host=hostCheck(context),", "mode=hostCheck(context),host=mode!==void 0,");

test("reporting mode presence selects the same portable review, fixes and simplify texts", () => {
  assert.deepEqual(extract(reportingModeFixture).texts, extract().texts);
  let renamed = reportingModeFixture;
  for (const name of ["mode", "host", "hostCheck", "agentCheck"]) {
    renamed = renamed.replaceAll(new RegExp(`\\b${name}\\b`, "g"), `renamed_${name}`);
  }
  assert.deepEqual(extract(renamed.replaceAll("/bundle/runtime.js", "/renamed/chunk.js")).texts, extract().texts);
});

test("model-dependent routing uses the explicit high recipe for both review and fixes", () => {
  const changed = reportingModeFixture
    .replace("function fixInstructions(host)", 'function fixInstructions(host, bugsOnly)')
    .replace("Fix original.", '${bugsOnly ? "Wrong recipe" : "Fix original."}')
    .replace("async function reviewCommand", `const recipes={default:{high:{cell:"bugs-high"}},model:{high:{cell:"high"}}};
async function reviewCommand`)
    .replace("let agents=", 'let family=context.model,effort=context.effort,recipe=recipes[family][effort];let agents=')
    .replace('route("high",', 'route(recipe.cell,')
    .replace('fixInstructions(host):', 'fixInstructions(host,recipe.cell.startsWith("bugs-")):');
  assert.deepEqual(extract(changed).texts, extract().texts);
  assert.throws(() => extract(changed.replace('model:{high:{cell:"high"}}', 'model:{high:{cell:"other"}}')),
    /Expected one explicit high review recipe, found 0/);
  assert.throws(() => extract(changed.replace('default:{high:{cell:"bugs-high"}}', 'default:{high:{cell:"high"}}')),
    /Expected one explicit high review recipe, found 2/);
  assert.throws(() => extract(changed.replace('return [{type:"text",text:`${route', 'recipe=other;return [{type:"text",text:`${route')),
    /Mutable or duplicate official runtime binding/);
});

test("unknown or mutable runtime selectors fail closed before symbolic overrides", () => {
  for (const [label, changed] of [
    ...["mode!=void 0", "mode!==null", "mode!==dynamicValue", "mode!==void dangerous()", "mode===void 0"]
      .map((expression) => [expression, reportingModeFixture.replace("mode!==void 0", expression)]),
    ["computed call", reportingModeFixture.replace("mode=hostCheck(context)", "mode=runtime[method](context)")],
    ["optional call", reportingModeFixture.replace("mode=hostCheck(context)", "mode=hostCheck?.(context)")],
    ["spread call", reportingModeFixture.replace("mode=hostCheck(context)", "mode=hostCheck(...context)")],
    ["await wrapper", reportingModeFixture.replace("mode=hostCheck(context)", "mode=await hostCheck(context)")],
    ["mutable mode", reportingModeFixture.replace('return [{type:"text",text:`${route', 'mode="spawn";return [{type:"text",text:`${route')],
    ["mutable selector", reportingModeFixture.replace('return [{type:"text",text:`${route', 'host=true;return [{type:"text",text:`${route')],
    ["mutable predicate", reportingModeFixture.replace('function register(){', 'hostCheck=other;function register(){')],
    ["duplicate mode", reportingModeFixture.replace("let agents=", "var mode;var agents=")],
    ["conflicting predicates", reportingModeFixture.replace("mode=hostCheck(context)", "mode=agentCheck(context)")],
    ["nonfunction predicate", reportingModeFixture.replace('function hostCheck(context){throw new Error("Runtime must not execute")}', 'const hostCheck=42;')],
    ["cyclic mode", reportingModeFixture.replace("mode=hostCheck(context)", "mode=mode")],
  ]) assert.throws(() => extract(changed), undefined, label);
});

test("renamed symbols, moved modules, and changed fragment prose need no metadata mirror", () => {
  let changed = fixture;
  for (const name of ["reuse", "simplification", "altitude", "high", "route", "reviewCommand", "Agent", "agentCheck", "hostCheck"]) {
    changed = changed.replaceAll(new RegExp(`\\b${name}\\b`, "g"), `renamed_${name}`);
  }
  // The selected effort label is an interface value, not a minified identifier.
  changed = changed.replaceAll('"renamed_high"', '"high"');
  changed = changed.replaceAll("/bundle/runtime.js", "/other/renamed-chunk.js")
    .replaceAll("Reuse original", "Entirely rewritten reuse guidance")
    .replaceAll("Altitude original", "Entirely rewritten altitude guidance");
  const result = extract(changed);
  for (const name of ["review", "simplify"]) {
    assert.match(result.texts[name].text, /Entirely rewritten reuse guidance/);
    assert.match(result.texts[name].text, /Entirely rewritten altitude guidance/);
  }
});

test("unknown selected code, missing commands and ambiguous imports fail closed", () => {
  for (const changed of [
    fixture.replace('reuse="Reuse original"', 'reuse=process.env.SECRET'),
    fixture.replace('reuse="Reuse original"', 'reuse=(()=>globalThis)()'),
    fixture.replace('reuse="Reuse original"', 'reuse=new Function("return 1")()'),
    fixture.replace('const cleanup=', 'reuse="changed later";const cleanup='),
    fixture.replace('reviewName="code-review"', 'reviewName="other-command"'),
    `${fixture}\0${fixture.split("\0")[0]}`,
  ]) assert.throws(() => extract(changed));
});

test("unsupported old package layout produces an explicit extraction error", () => {
  assert.throws(() => extract("old monolithic binary layout"), /No embedded JavaScript modules/);
});

test("a Bun compiled program with no entry-point source produces a distinct error", () => {
  const module = Buffer.alloc(52);
  const offsets = Buffer.alloc(32);
  const trailer = Buffer.from("\n---- Bun! ----\n");
  const length = Buffer.alloc(8);
  offsets.writeBigUInt64LE(BigInt(module.length));
  offsets.writeUInt32LE(module.length, 12);
  offsets.writeUInt32LE(1 << 14, 28);
  length.writeBigUInt64LE(BigInt(module.length + offsets.length + trailer.length));
  const extractProgram = () => extractOfficialSkills(Buffer.concat([length, module, offsets, trailer]));
  const unknown = (error) => error.constructor === Error && /No embedded JavaScript modules/.test(error.message);

  assert.throws(extractProgram, SourceLessBundleError);
  for (const offset of [12, 20]) {
    module.writeUInt32LE(4, offset);
    assert.throws(extractProgram, unknown);
    module.writeUInt32LE(0, offset);
  }
  offsets.writeUInt32LE(1, 16);
  assert.throws(extractProgram, unknown);
  offsets.writeUInt32LE(0, 16);
  offsets.writeUInt32LE(0, 28);
  assert.throws(extractProgram, unknown);
});

test("official download validates version and integrity and records provenance", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "official-test-"));
  const originalFetch = globalThis.fetch;
  try {
    fs.mkdirSync(path.join(directory, "package"));
    fs.writeFileSync(path.join(directory, "package", "claude"), fixture);
    execFileSync("tar", ["-czf", "fixture.tgz", "package/claude"], { cwd: directory, windowsHide: true });
    const archive = fs.readFileSync(path.join(directory, "fixture.tgz"));
    const metadata = { name: OFFICIAL_PACKAGE, version: "9.9.9", dist: {
      tarball: "https://registry.npmjs.org/fixture.tgz", integrity: `sha512-${digest(archive, "sha512", "base64")}`,
    } };
    globalThis.fetch = async (url) => {
      assert.equal(new URL(url).hostname, "registry.npmjs.org");
      return String(url).endsWith(".tgz") ? new Response(archive) : new Response(JSON.stringify(metadata));
    };
    const snapshot = await fetchOfficialSnapshot("9.9.9");
    assert.equal(snapshot.source.version, snapshot.claudeCodeVersion);
    assert.equal(snapshot.source.bundleSha256, digest(fixture));
    assert.equal(snapshot.texts.review.sha256, digest(snapshot.texts.review.text));
    metadata.version = "9.9.8";
    await assert.rejects(() => fetchOfficialSnapshot("9.9.9"), /version mismatch/);
    metadata.version = "9.9.9";
    metadata.dist.integrity = `sha512-${digest("wrong", "sha512", "base64")}`;
    await assert.rejects(() => fetchOfficialSnapshot("9.9.9"), /integrity mismatch/);
  } finally {
    globalThis.fetch = originalFetch;
    const relative = path.relative(os.tmpdir(), directory);
    assert.ok(!path.isAbsolute(relative) && relative.startsWith("official-test-") && !relative.includes(path.sep));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
