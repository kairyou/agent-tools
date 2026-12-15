# Claude skill extraction research

## Source-based extraction

Claude Code 2.1.316 changed the host-reporting selector from a direct boolean
predicate to a comparison between a reporting mode and `undefined`. The static
extractor now resolves the immutable mode binding and supplies `undefined` at
the predicate, so the review router, formatter, and fixes use the same disabled
mode. The regression tests cover selector and binding changes. The official
Linux x64 packages 2.1.314, 2.1.316, and 2.1.337 produced the same four selected
texts as the then-accepted 2.1.293 snapshot.
[2.1.314](https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/2.1.314)
· [2.1.316](https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/2.1.316)
· [2.1.337](https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/2.1.337)
· [Extractor](../bundle.mjs) · [Tests](../../../tests/claude-skill-bundle.test.mjs)

## Ahead-of-time builds

Anthropic moved all binaries to ahead-of-time compilation in
[2.1.339](https://github.com/anthropics/claude-code/releases/tag/v2.1.339).
In 2.1.347, the Windows x64 and arm64, macOS Intel and Apple Silicon, and
Linux x64 official npm executables all failed static extraction with an empty
Bun entry source and source map. Tarball integrity was verified before inspection.
[Windows x64](https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/2.1.347)
· [Windows arm64](https://registry.npmjs.org/@anthropic-ai/claude-code-win32-arm64/2.1.347)
· [macOS Intel](https://registry.npmjs.org/@anthropic-ai/claude-code-darwin-x64/2.1.347)
· [macOS Apple Silicon](https://registry.npmjs.org/@anthropic-ai/claude-code-darwin-arm64/2.1.347)
· [Linux x64](https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/2.1.347)

## Runtime capture

The [runtime adapter](../runtime.mjs) runs the verified CLI against a loopback
mock API with a temporary Git fixture and a dummy API key. It reads the last
expanded command block, checks that Agent is available and ReportFindings is
disabled, and invokes the high review command with and without `--fix`.
The default review prompt provides the JSON contract. On 2.1.347, passing
`--json` directly to the official command was interpreted as a review target.
Running `/simplify` under `--bare` selected different content from the
Agent-enabled invocation. [Official commands](https://code.claude.com/docs/en/commands)
· [CLI flags](https://code.claude.com/docs/en/cli-reference)
· [Custom gateways](https://code.claude.com/docs/en/llm-gateway)

On 2026-12-15, both npm `stable` (2.1.345) and `latest` (2.1.347) passed runtime
capture on Windows x64. All four selected texts and both generated skills were
identical across the two versions. The accepted snapshot uses 2.1.347.
[2.1.345](https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/2.1.345)
· [2.1.347](https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/2.1.347)

### Review recipe history

Verified official Windows x64 executables with the same runtime settings
(`claude-sonnet-4-6`, explicit high, 10 findings, Agent enabled, ReportFindings disabled).

| Versions tested | Runtime review recipe |
| --- | --- |
| 2.1.293, 2.1.327 | Eight inline angles including cleanup and altitude, followed by deduplication without an independent verifier. |
| 2.1.328, 2.1.337, 2.1.339, 2.1.341, 2.1.345, 2.1.347 | Four inline angles covering correctness and conventions, followed by deduplication. The JSON contract includes `severity`. |

Anthropic announced inline prompts for models without tuned settings in
[2.1.274](https://github.com/anthropics/claude-code/releases/tag/v2.1.274) and
narrowed most models' review scope to bugs and conventions in
[2.1.328](https://github.com/anthropics/claude-code/releases/tag/v2.1.328).
The former static snapshot selected a generic high recipe with an independent
verification pass. Runtime capture selects the configured model's dispatched
recipe. The `origin/HEAD` comparison was present by 2.1.337 and absent in the
2.1.328 runtime prompt.

## Other sources

- [unbun](https://github.com/cc-friend/unbun#ahead-of-time-aot-builds) reads module tables and assets from ahead-of-time builds. [cc2js](https://github.com/cc-friend/cc2js#why-21337-is-the-last-version) converts Claude Code through 2.1.337, and newer version requests fall back to that release.
- [tweakcc-fixed](https://github.com/skrabe/tweakcc-fixed/blob/ce40849928cd6dea8914334077b25bd8f7e9f9d7/tools/lib/aotInventory.mjs) inventories strings and assets. [Piebald](https://github.com/Piebald-AI/claude-code-system-prompts/blob/main/COMPILED-PROMPT-CHANGES.md) has a full prompt catalog through 2.1.337 and selected changes for newer releases.
- [Inselite agent-review-skills](https://github.com/Inselite/agent-review-skills) provides installable community skills. Anthropic publishes its own [PR review plugin](https://github.com/anthropics/claude-plugins-official/blob/main/plugins/code-review/commands/code-review.md) and [simplification subagent](https://github.com/anthropics/claude-plugins-official/blob/main/plugins/code-simplifier/agents/code-simplifier.md) with separate workflows.
