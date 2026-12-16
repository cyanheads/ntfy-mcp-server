# ntfy-mcp-server - Directory Structure

Generated on: 2026-12-16 08:07:19

```text
ntfy-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 1.0.x/
│   ├── 2.0.x/
│   ├── 2.1.x/
│   ├── 2.2.x/
│   ├── 2.3.x/
│   ├── 2.4.x/
│   └── template.md
├── docs/
│   ├── ntfy/
│   │   ├── subscribe/
│   │   │   └── api.md
│   │   ├── emojis.md
│   │   ├── examples.md
│   │   ├── index.md
│   │   ├── publish.md
│   │   └── SOURCES.md
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build-emoji-tags.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── prune-musl-packages.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── ntfy-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   ├── load-env-file.ts
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── ntfy-topic.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── ntfy-fetch-messages.tool.ts
│   │       │   ├── ntfy-manage-message.tool.ts
│   │       │   ├── ntfy-publish-message.tool.ts
│   │       │   └── ntfy-search-emoji-tags.tool.ts
│   │       └── utils/
│   │           ├── confirm-action.ts
│   │           ├── encoded-word.ts
│   │           ├── limit-clamp.ts
│   │           ├── markdown-literal.ts
│   │           ├── present.ts
│   │           └── quota-enrichment.ts
│   ├── services/
│   │   ├── emoji-tags/
│   │   │   ├── data.generated.ts
│   │   │   └── emoji-tag-service.ts
│   │   └── ntfy/
│   │       ├── base-url-guard.ts
│   │       ├── error-classifier.ts
│   │       ├── message-shape.ts
│   │       ├── ntfy-service.ts
│   │       ├── quota.ts
│   │       └── types.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── helpers/
│   │   └── commonmark.ts
│   ├── resources/
│   │   └── ntfy-topic.resource.test.ts
│   ├── scripts/
│   │   └── clean-mcpb.test.ts
│   ├── services/
│   │   ├── ntfy/
│   │   │   ├── base-url-guard.test.ts
│   │   │   ├── error-classifier.test.ts
│   │   │   ├── message-shape.test.ts
│   │   │   ├── ntfy-service.test.ts
│   │   │   └── quota.test.ts
│   │   └── emoji-tag-service.test.ts
│   ├── tools/
│   │   ├── utils/
│   │   │   ├── limit-clamp.test.ts
│   │   │   ├── markdown-literal.test.ts
│   │   │   ├── present.test.ts
│   │   │   └── quota-enrichment.test.ts
│   │   ├── ntfy-fetch-messages.tool.test.ts
│   │   ├── ntfy-manage-message.tool.test.ts
│   │   ├── ntfy-publish-message.tool.test.ts
│   │   └── ntfy-search-emoji-tags.tool.test.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
