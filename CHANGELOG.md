# Changelog

## 0.2.0 — 2026-12-29

First public release, consolidating the local 0.1.0 development line and verified against DeepSeek Harness **0.4.0-rc.1** on Node.js ≥ 22.19.0.

### Added
- `engines.dsh: "^0.4.0-rc.1"`, `dsh.compatibility.verifiedRuntimes: ["0.4.0-rc.1"]`, repository metadata, MIT LICENSE, this changelog and `.gitignore`.
- Install and configuration instructions in the README.

### Fixed
- Updated `peerDependencies` / `devDependencies` to DSH 0.4 runtime versions.
- Removed the obsolete `structured` field read from `SubagentResult` (DSH 0.3 removed it; the final assistant output is still taken from `result.output`).
- CLI defaults now match the verified MiniMax Code CLI 0.8.3 headless invocation (`exec --input - --model minimax/{model} --effort {effort} --output-format text`, task on stdin) instead of the placeholder `-p {prompt}` / `argv` pair.
- The "CLI not found" hint now names the npm package `@minimax-ai/code`.
- `docs/DETAIL.md` self-check count corrected (19 → 22) and defaults table updated.

### Verified
- `node test/selftest.mjs`: 22/22 checks pass offline (window boundaries, redaction, environment isolation, CLI launching/quoting, timeout and cancellation).
- API usage checked against the DSH 0.4.0-rc.1 sources: `llm.resolveModelInfo`, `llm.stream`, `subagents.startActivation` (provider `spawn`, `agentOptions` capability), `ToolExecutionInput.agent`, `systemPrompt.section`, `ctx.effect` + `ctx.tools.register`.
