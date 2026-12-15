# Claude skill upstream sync

This maintainer-only tool derives `at-review` and `at-simplify` directly from
the official Claude Code npm package. It is outside the published package.

## Workflow

```text
npm run claude-skills:fetch
npm run claude-skills:inspect
npm run claude-skills:apply -- --dry-run
npm run claude-skills:apply -- --write
npm run claude-skills:check
```

Fetching requires `tar` and `git` on PATH. Without `--version`, it selects npm
latest and checks the matching Linux x64 package for embedded JavaScript. For
source-less builds, it runs the integrity-verified executable for the host
platform in a temporary fixture and captures the expanded prompts from requests
to a loopback mock API. The mock returns a fixed reply and uses a dummy API key.

`fetch` writes `upstream/pending.json` and a report only after successful
extraction. Review the generated diff before using `apply --write`, which promotes
the snapshot to `current.json`. `check` reproduces the skills offline.
Unchanged selected content does not create a version-only update.

The scheduled Action fetches, renders, builds, and tests before opening a draft
PR. Review the official snapshot and generated skills together. While a sync PR
is open, later runs leave its branch untouched. Merge accepts the snapshot;
publishing remains separate.

If extraction or validation fails, download `claude-skill-sync-diagnostics` from
the run for fetch/render logs and available snapshots.

## Extraction and limits

For bundles with source, the extractor locates `code-review` and `simplify` in
embedded JavaScript modules, follows their references, and statically interprets
the selected prompt-producing code. It does not match full prompt sentences or
pin minified variable names. Reuse, Simplification, Altitude, and other referenced
content are included automatically. The runtime path invokes
`/code-review high --max-findings 10` with and without `--fix`, and `/simplify`.
It reads the JSON output contract from the default review prompt and captures the
expanded command blocks. The tool list must include Agent and exclude ReportFindings.

The selected review variant is the explicit `high` recipe with agents available,
host reporting disabled, and a ten-finding limit. See [RULES.md](RULES.md) for
local adaptations and [research](research/README.md) for package findings.

Changes to packaging, command routing, or selected runtime expressions may require
an extractor update; ordinary prose,
fragment changes, and symbol renaming do not require sentence patches.

The snapshot records the package version, npm SHA-512 integrity, bundle hash,
selection, extracted texts, and their SHA-256 hashes. It also records source-module
hashes for static extraction or the model and commands for runtime capture.
The renderer retains Markdown output by default, opt-in `--json` and `--fix`, and
portable instruction-file/tool wording. Always review behavioral changes in the PR.
