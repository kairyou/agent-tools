# 仓库结构

```text
agent-tools/
├── .claude-plugin/    # Claude Code/plugin 生态的 manifest.
├── .codex-plugin/     # Codex plugin manifest.
├── .zcode-plugin/     # ZCode plugin manifest.
├── capabilities/      # Runtime capabilities, 一个一目录.
│   ├── statusline/    # Claude Code 和 Codex 状态栏.
│   ├── usage/         # 网关额度, 输出速度和用量适配.
│   ├── vision/        # 跨模型识图与各 Agent adapter.
│   └── log/           # Session work log hooks 与 plugins.
├── skills/            # 可复用的 Agent Skills.
│   ├── workflow/      # 工作流类 skills.
│   │   ├── at-commit/   # 生成 Conventional Commits message.
│   │   ├── at-daily-log/ # 根据 Git 历史生成工作日报.
│   │   ├── at-review/   # 审查本地或托管改动中的 bug、回归风险与约定违规.
│   │   ├── at-self-eval/ # 根据 Git 历史和日志生成绩效自评.
│   │   └── at-simplify/ # 检查代码复用、效率和抽象层次, 减少改动中的冗余和复杂度.
│   └── systems/       # 面向外部系统的自包含 Skills.
│       └── at-zentao/   # 自包含的禅道研发事项与任务生命周期工作流.
├── docs/              # 高级指南和贡献者参考.
├── tools/             # 仅供维护者使用的上游同步和仓库工具.
└── scripts/           # 安装, 同步, 校验和仓库维护脚本.
```

`at-review` 和 `at-simplify` 比较本地分支时, 优先使用目标远端的默认分支.
上游 skill 的维护参见[同步流程](../../tools/claude-skill-sync/README.md).
