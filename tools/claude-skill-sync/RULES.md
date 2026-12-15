# Claude skill composition rules

The generated skills use Claude Code's registered `code-review` and `simplify`
commands from the official npm package. They retain the selected upstream content
while adapting output and tool assumptions for portable skills.

## Selected variants

| Skill | Selection |
| --- | --- |
| `at-review` | Explicit `high` recipe, Agent available, host reporting disabled, at most 10 findings, optional fix instructions |
| `at-simplify` | Agent available, no supplied target, upstream cleanup and fix workflow |

`high` names the recipe selected from the official effort router. The tool does
not reproduce model-specific default routing, user settings, feature flags,
telemetry, PR comment posting, or session-dependent prefixes.

## Official extraction

`official.mjs` downloads the matching Linux x64 package and verifies npm's SHA-512
integrity before reading `package/claude` through `tar`. `bundle.mjs` parses its
embedded JavaScript modules as data. On a source-less build, `runtime.mjs` runs
the verified host executable with an isolated profile, a fixed model, and a
temporary Git fixture. It reads the expanded command block from each request to
a loopback mock API, checks the tool selection, and derives the JSON and fixes
sections from the default and `--fix` review variants.

Command registration identifies the entrypoints. The review call site supplies
the effort router, output formatter, and Agent/host-reporting predicates. Local
selection values choose the high recipe and the fix-flag branch. When routing
uses a model-family table, the extractor takes the `high` recipe from the table
and uses it for both review and fixes. The simplify handler is interpreted with
an empty target and Agent availability enabled.
When reporting availability compares a mode with `void 0`, its predicate is
constrained to `undefined`, so both formatting and fixes keep host reporting off.

The static reader supports literals, strings, templates, references, imported
bindings, function calls with default arguments and simple object parameters,
conditionals, logical expressions, strict equality, concatenation, arrays,
static objects and object spread, local declarations, return, if, and switch.
String operations are limited to `trim` and `startsWith`. It rejects unknown active
operations, missing or ambiguous imports/commands, and excessive interpretation.
It never calls upstream JavaScript through eval, Function, or dynamic import.

Reuse, Simplification, Altitude, and other referenced text come from the same
official package. The snapshot stores complete selected texts. Any selected
text change participates in candidate review.

## Local adaptations

- Markdown findings by default; the official JSON contract is scoped to `--json`.
- Apply the official fixes section only when `--fix` was passed.
- Use common file-reading and search verbs and generalize Agent and host-reporting tool names.
- Include `AGENTS.md` and agent-level instructions alongside `CLAUDE.md`.
- Quote `@{upstream}` for PowerShell and express shell restrictions as command guidance.
- Use portable skill names and frontmatter.
- Add read-only hosted PR/MR target guidance through `references/review-targets.md`.

Portability rewrites normalize tool and instruction-file names across formatting
and naming variations. They do not infer workflow changes; upstream text changes
remain part of the candidate diff for review.

The output contract is located using text extracted from the same package, not a
fixed sentence. Other upstream content, including unavailable-Agent fallback
instructions within the high recipe, remains intact.

## Verification boundary

Static extraction was verified on 2.1.260, 2.1.292, 2.1.293, 2.1.314, 2.1.316,
2.1.330, and 2.1.337. Claude Code 2.1.345 (stable) and 2.1.347 (latest) were
verified on the Windows x64 runtime path. Changes to the module format or expanded
command structure can require extractor maintenance. Validation failures stop
candidate generation.
