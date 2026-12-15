import { sha256, TEXT_NAMES } from "./lib.mjs";

const REVIEW_TARGET_GUIDANCE = `If the argument is a hosted pull/merge request URL or a numeric PR/MR identifier,
read \`references/review-targets.md\` from this skill directory before running
commands. Follow its read-only resolution and authentication fallback rules;
do not switch the user's working tree or write to the hosting service.`;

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
    .replace(/`git diff\s+(@\{(?:upstream|u)\}\.{2,3}HEAD)`/g, '`git diff "$1"`')
    .replace(/\b(?:three|\d+) forms need permission, so\s+never write them: /gi, "Do not construct a diff command using any of these forms: ")
    .replace(/`\/simplify\b/g, "`at-simplify").replace(/`\/code-review`/g, "`at-review`");
  return portableInstructionFileNames(portableText);
}

function renderOutput(text, maxFindings) {
  const output = `### JSON mode\n\nOnly when \`--json\` was explicitly passed, follow this output contract:\n\n${text.replace(/^##[^\n]*(?:\n|$)/, "").trim()}`;
  const limit = maxFindings === "all" ? "no maximum" : `at most ${maxFindings}`;
  const noFindings = 'If no findings remain, write exactly "No findings." and stop.';
  return `## Output\n\nUnless \`--json\` was explicitly passed, the main agent's final answer is a Markdown report, nothing else. Structure it exactly:\n\n**Summary** - 1-2 sentences on the review scope and what was found. If the diff was empty, write exactly "No changes to review." and stop. ${noFindings}\n\n**Findings** - one numbered block per finding, most-severe first, ${limit}. Assign each finding \`High\`, \`Medium\`, or \`Low\` from its concrete impact and likelihood:\n\n\`\`\`text\n1. High|Medium|Low: summary\n   file:line\n   Failure: <failure_scenario>\n\`\`\`\n\n${output}`;
}

export function renderSkills(snapshot) {
  validateSnapshot(snapshot);
  const { review, output, fixes, simplify } = Object.fromEntries(Object.entries(snapshot.texts).map(([name, content]) => [name, content.text]));
  if (review.split(output).length !== 2) throw new Error("Official review must contain its selected output contract exactly once");
  const body = review.replace(output, renderOutput(output, snapshot.selection.maxFindings));
  const fixBody = fixes.replace(/^##[^\n]*(?:\n|$)/, "").trim().replace("The `--fix` flag was passed. ", "");
  const simplifyBody = portable(simplify)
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
