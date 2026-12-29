# dsh-plugin-m4-delegate

DeepSeek Harness plugin: delegate work to MiniMax **M4** with reasoning depth **max**, routed by the local clock — the
local MiniMax Code CLI (half quota) between 23:00 and 09:00, the harness' own `minimax-cn` route at other times.

Tools:

- `m4_delegate` — one self-contained task; returns the transport used and its output.
- `m4_route_status` — read-only window, route, next switch, CLI and model availability.

Scope: the plugin reads no credential, writes no file outside its own package, changes no harness or CLI
configuration, and hands the CLI child a minimal environment instead of this process' environment. Reported
diagnostics are redacted.

## 版本兼容性（0.2.0）

- **已验证运行时**：DeepSeek Harness **0.4.0-rc.1**（Node.js ≥ 22.19.0）。
- **声明范围**：`package.json` 的 `engines.dsh` 为 `^0.4.0-rc.1`，DSH 在安装和启动时按此判定；支持 DSH 0.4.x，不再声明支持 0.1.x–0.3.x。
- **实测记录**：`dsh.compatibility.verifiedRuntimes` 为 `["0.4.0-rc.1"]`，仅作人工记录，DSH 不读取该字段。
- 0.2.0 的恢复与兼容性修正见 [CHANGELOG.md](./CHANGELOG.md)。

## Requirements

- DeepSeek Harness **0.4.0-rc.1** (or another 0.4.x release) and Node.js ≥ 22.19.0.
- **API route (09:00–23:00 local time):** the `minimax-cn` LLM provider configured in the profile, and a
  `MiniMax-M4` entry on that route with reasoning effort `max`.
- **Code route (23:00–09:00 local time):** the official MiniMax Code CLI (`@minimax-ai/code`, binary `mcode`)
  installed and signed in once. Version 0.8.3 was verified with the headless form
  `mcode exec --input - --model minimax/{model} --effort {effort} --output-format text`, with the task sent on
  stdin. This is the built-in default.

## Install

```bash
# Straight from GitHub
dsh plugin --profile web add github:sevastopol36/dsh-plugin-m4-delegate

# Or clone first and install from the local directory
git clone https://github.com/sevastopol36/dsh-plugin-m4-delegate.git
dsh plugin --profile web add ./dsh-plugin-m4-delegate
```

Restart the profile afterwards (`dsh web`). The example profile configuration below mirrors the verified
setup; adjust `mcodeCommand` if the CLI is not on the harness process' PATH:

```yaml
- id: m4-delegate
  name: dsh-plugin-m4-delegate
  config:
    mcodeCommand: 'mcode'
    mcodePromptVia: stdin
    mcodeArgs:
      - exec
      - --input
      - '-'
      - --model
      - minimax/{model}
      - --effort
      - '{effort}'
      - --output-format
      - text
```

## Self-check

```bash
node test/selftest.mjs   # 22 offline checks, no real CLI and no credential
```

See `docs/DETAIL.md` for parameters, requirements and the full configuration table.
