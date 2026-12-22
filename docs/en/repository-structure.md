# Repository structure

```text
agent-tools/
├── .claude-plugin/    # Claude Code/plugin ecosystem manifest.
├── .codex-plugin/     # Codex plugin manifest.
├── .zcode-plugin/     # ZCode plugin manifest.
├── capabilities/      # Runtime capabilities, one directory each.
│   ├── statusline/    # Claude Code and Codex status lines.
│   ├── usage/         # Gateway quota, output speed, and usage adapters.
│   ├── vision/        # Cross-model image understanding and host adapters.
│   └── log/           # Session work-log hooks and plugins.
├── skills/            # Reusable Agent Skills.
│   ├── workflow/      # Workflow-oriented skills.
│   │   ├── at-commit/   # Conventional Commit message skill.
│   │   ├── at-daily-log/ # Daily work reports from Git history.
│   │   ├── at-review/   # Review local or hosted changes for bugs, regressions, and convention violations.
│   │   ├── at-self-eval/ # Performance self-evaluations from Git history and logs.
│   │   └── at-simplify/ # Reduce redundancy and complexity through reuse, efficiency, and abstraction review.
│   └── systems/       # Self-contained Skills for external systems.
│       └── at-zentao/   # Self-contained ZenTao development and task-lifecycle workflow.
├── docs/              # Advanced guides and contributor reference.
├── tools/             # Maintainer-only upstream sync and repository tooling.
└── scripts/           # Install, sync, validation, and maintenance scripts.
```

`at-review` and `at-simplify` prefer the target remote's default branch when comparing local branches.
For upstream skill maintenance, see the [sync workflow](../../tools/claude-skill-sync/README.md).
