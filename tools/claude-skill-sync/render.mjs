import { sha256, TEXT_NAMES } from "./lib.mjs";

const REVIEW_TARGET_GUIDANCE = `If the argument is a hosted pull/merge request URL or a numeric PR/MR identifier,
read \`references/review-targets.md\` from this skill directory before running
commands. Follow its read-only resolution and authentication fallback rules;
do not switch the user's working tree or write to the hosting service.`;

function withDiffScope(text) {
  const phases = text.split(/(?=^## )/m).filter((block) => /^## Phase 0\b/.test(block));
  if (phases.length !== 1) throw new Error("Expected one Phase 0");
  const [phase] = phases;
  // Change only the default comparison and its fallback, preserving adjacent instructions.
  const updated = phase
    .replace(/\s+(?:Only )?[Ii]f (?:that|it) fails,(?:[^.`]|`[^`]+`)*`git diff HEAD~1`[^.`]*\./, "")
    .replace(/\s+\(or\s+`git diff main\.\.\.HEAD`\s+\/\s+`git diff HEAD~1`\s+if there(?:'s| is) no upstream\)/, "")
    .replace(/\b([Rr]un|[Uu]se)\s+`git diff "?(?:origin\/HEAD|@\{(?:upstream|u)\})\.\.\.HEAD"?`(?: by\s+itself, exactly as written,)?/,
      (_, verb) => (/^[A-Z]/.test(verb) ? "Choose" : "choose") +
        " the default branch from `git branch -a` as `<base>` (prefer the target remote, e.g. `upstream/main` in a fork) and run `git diff <base>...HEAD`");
  if (/`git diff "?(?:(?:main|origin\/HEAD|@\{(?:upstream|u)\})\.\.\.HEAD|HEAD~1)"?`/.test(updated)) {
    throw new Error("Unexpected Phase 0 diff command");
  }
  return text.replace(phase, () => updated);
}

function validateSnapshot(snapshot) {
  if (snapshot.schemaVersion !== 3 || snapshot.source?.version !== snapshot.claudeCodeVersion) {
    throw new Error("Official snapshot schema or version mismatch");
  }
  for (const name of TEXT_NAMES) {
    const content = snapshot.texts?.[name];
    if (!content?.text || sha256(content.text) !== content.sha256) throw new Error(`Invalid official content: ${name}`);
  }
}

function compactMarkdownProse(text) {
  return text.split(/\n{2,}/).map((block) => /^(?:#|```|\[|`[^`]+`$|(?:[-*+]|\d+[.)])\s)/.test(block)
    ? block : block.replace(/\n/g, " ")).join("\n\n");
}

function portableInstructionFileNames(text) {
  return text.replace(/(?:AGENTS\.md|CLAUDE(?:\.local)?\.md)(?:\s+or\s+(?:AGENTS\.md|CLAUDE(?:\.local)?\.md))*/gi, (files) =>
    /\bAGENTS\.md\b/i.test(files) ? files : `AGENTS.md or ${files}`);
}

function portable(text) {
  const portableText = text.replace(/\b(?:via|using|through|with)\s+(?:the\s+)?Agent tool\b/gi, "using multi-agent support")
    .replace(/\bthe\s+Agent tool\b/gi, "multi-agent support")
    .replace(/\bAgent tool\b/gi, "multi-agent support")
    .replace(/\b[A-Z][A-Za-z0-9]*\s+tool\b/g, "host-specific reporting tool")
    .replace(/\bThen\s+Read\b/gi, "Then read")
    .replace(/\bGrep\b/gi, "search")
    .replace(/The user-level\s+~\/\.claude\/CLAUDE(?:\.local)?\.md/gi, "The current agent's user-level instruction file")
    .replace(/~\/\.claude\/CLAUDE(?:\.local)?\.md/gi, "the current agent's user-level instruction file")
    .replace(/CLAUDE(?:\.local)?\.md files/gi, "instruction files")
    .replace(/CLAUDE(?:\.local)?\.md path/gi, "instruction file path")
    .replace(/no CLAUDE(?:\.local)?\.md/gi, "no instruction file")
    .replace(/which CLAUDE(?:\.local)?\.md rule/gi, "which project instruction")
    .replace(/\b(?:three|\d+) forms need permission, so\s+never write them: /gi, "Do not construct a diff command using any of these forms: ")
    .replace(/`\/simplify\b/g, "`at-simplify").replace(/`\/code-review`/g, "`at-review`");
  return portableInstructionFileNames(portableText);
}

function jsonContract(text) {
  const contract = text.replace(/^##[^\n]*(?:\n|$)/, "").trim();
  // Replace the count target alone. A new sentence in the same paragraph must survive.
  const target = /(^|\n)(?:target|aim\s+for|find|report|return|emit)\s+[*_`]*(?:at\s+least|a\s+minimum\s+of)\s+\w+\s+findings?[*_`]*(?:\.(?=\s|$)|(?=\n\n|$))/gi;
  const caveat = "If fewer genuine findings exist, emit what you have — do not invent to hit the floor.";
  const updated = contract.replace(target, "$1Report only genuine findings.")
    .replace(/(Report only genuine findings\.)(\s+If\s+fewer[^.]+\.)/gi, (sentence, lead, next) =>
      next.trim().replace(/\s+/g, " ") === caveat ? lead : sentence);
  const plain = updated.replace(/[*_`]/g, "").replace(/\s+/g, " ");
  if (/\b(?:at least|minimum(?: of)?) \w+ findings?\b/i.test(plain)) {
    throw new Error("Unexpected minimum in the JSON output contract");
  }
  return updated;
}

function renderOutput(text, maxFindings) {
  const output = `### JSON mode\n\nOnly when \`--json\` was explicitly passed, follow this output contract:\n\n${jsonContract(text)}`;
  const limit = maxFindings === "all" ? "no maximum" : `at most ${maxFindings}`;
  const noFindings = 'If no findings remain, write exactly "No findings." and stop.';
  return `## Output\n\nUse the selected format's severity labels and ordering.\n\nUnless \`--json\` was explicitly passed, the main agent's final answer is a Markdown report, nothing else. Structure it exactly:\n\n**Summary** - 1-2 sentences on the review scope and what was found. If the diff was empty, write exactly "No changes to review." and stop. ${noFindings}\n\n**Findings** - one numbered block per finding, most-severe first, ${limit}. Assign each finding \`High\`, \`Medium\`, or \`Low\` from its concrete impact and likelihood:\n\n\`\`\`text\n1. High|Medium|Low: summary\n   file:line\n   Failure: <failure_scenario>\n\`\`\`\n\n${output}`;
}

export function renderSkills(snapshot) {
  validateSnapshot(snapshot);
  const { review, output, fixes, simplify } = Object.fromEntries(Object.entries(snapshot.texts).map(([name, content]) => [name, content.text]));
  if (review.split(output).length !== 2) throw new Error("Official review must contain its selected output contract exactly once");
  const body = withDiffScope(review).replace(output, () => renderOutput(output, snapshot.selection.maxFindings));
  const fixBody = fixes.replace(/^##[^\n]*(?:\n|$)/, "").trim()
    .replace(/^The `--fix` flag was passed\.\s*/i, "")
    .replace(/\bfix each one\s+directly(?:,\s*whatever its kind or severity)?/i, "fix each eligible finding");
  const simplifyBody = portable(withDiffScope(simplify))
    .replace(/\bLaunch\s+(\*\*\d+ independent (?:review )?agents\*\*) using multi-agent support, all in a\s+single message so they run concurrently\.\s+Pass each agent the diff and one of/i,
      "Launch $1 concurrently in one message.\nGive each agent the diff and one of")
    .replace(/\bWait for all (?:four|\d+) agents to complete,\s*dedup findings\b/i,
      "After all review angles are complete, deduplicate findings");
  return {
    "at-review": `---
name: at-review
description: "Review code changes for bugs, regressions, and convention violations. Use for diffs, commit ranges, hosted PR/MR URLs, branches, paths, staged changes, or working-tree changes."
argument-hint: "[--fix] [<pr-or-mr-url|branch|path>]"
---

# Code Review

${REVIEW_TARGET_GUIDANCE}

${compactMarkdownProse(portable(body))}

## Applying fixes (--fix)

Only apply anything when \`--fix\` was passed. Otherwise skip this entire section.

Apply the instructions below only to issues introduced, worsened or re-exposed by this change. Report other pre-existing issues without editing them.

${portable(fixBody)}
`,
    "at-simplify": `---
name: at-simplify
description: "Refactor changed code to reduce duplication, complexity, and wasted work. Use for diffs, commit ranges, PRs, paths, staged changes, or working-tree changes."
argument-hint: "[<pr|branch|path>]"
---

# Simplify

${simplifyBody}
`,
  };
}
