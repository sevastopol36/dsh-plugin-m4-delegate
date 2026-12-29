# M4 delegation routes

`m4_delegate` hands one self-contained task to MiniMax **M4** with reasoning depth **max**, and picks the transport from the local clock:

| Local time | Transport | Why |
| --- | --- | --- |
| 23:00 – 09:00 | local MiniMax Code CLI | MiniMax Code charges half quota on the M4 plan in this window |
| 09:00 – 23:00 | DeepSeek Harness `minimax-cn` route | ordinary quota; never touches the Code plan |

The model and the thinking depth are fixed in configuration. They are never inherited from the calling session, from a child default, or from whatever the CLI happens to have selected — the CLI branch passes the task through a template that can carry `{model}` and `{effort}` for the same values.

## Scope and isolation

This plugin acts only inside itself. It does not reconfigure DeepSeek Harness or MiniMax Code, and it holds no credential.

| Area | Behaviour |
| --- | --- |
| Credentials | Reads none. The API route resolves its key inside the harness LLM adapter, which already owns it; no key appears in this package, in tool arguments, or in any result. |
| Child environment | The CLI child receives a fixed allowlist of OS variables (`PATH`, `PATHEXT`, `SystemRoot`, `ComSpec`, `TEMP`, `USERPROFILE`, `APPDATA`, …) plus `mcodeEnv`. Every other inherited variable is withheld, so provider keys, proxy credentials and session secrets never reach a third-party binary. |
| Diagnostics | Every string the plugin reports passes through redaction: `sk-…` keys, bearer/basic headers, `key: value` and JSON credential pairs, and JWT triples are masked before they reach the transcript. |
| Files | Writes nothing outside its own package. No temp files, no caches, no edits to `cordis.patch.yml`, `settings.yaml`, `~/.minimax/config.yaml` or any MiniMax state. |
| CLI processes | At most one run at a time (`serializeCliRuns`), so delegations queue instead of racing the Code runtime. On timeout or cancellation the whole process tree is killed — `child.kill()` alone would leave the real CLI running on Windows. |
| Shell path | A `.cmd`/`.bat` launcher is invoked through `cmd.exe /d /s /c` with one legitimate quoting form. A task containing `%`, `!`, `^` or a line break is refused on that path rather than escaped and hoped for; set `mcodePromptVia: stdin` to send such a task off the command line. |
| Registrations | Both tools and the prompt section are registered on the plugin's fiber, so unloading or hot-swapping the plugin removes them instead of leaving duplicates. |

## Tools

### `m4_delegate`

| Parameter | Meaning |
| --- | --- |
| `prompt` (required) | The complete, self-contained task. The delegate does not see this conversation. |
| `description` | 3–5 word label used for the subagent name and the CLI log line. |
| `mode` | `agent` (default) runs a real DSH subagent that can use tools; `ask` makes one tool-less model call. Only affects the API route. |
| `route` | `auto` (default) follows the clock; `code` forces the MiniMax Code CLI; `api` forces `minimax-cn`. |
| `cwd` | Working directory for the delegated run. |
| `timeout_seconds` | Wall clock for the CLI run, capped by `mcodeTimeoutMs`. |

The result is JSON: the chosen `route` and `why`, the `model` and `reasoning_effort` actually used, the `transport`, the elapsed time, and the `output` text.

When the CLI route fails and `onCodeFailure` is `api`, the same task is retried on the paid API route and the result carries a `degraded` note naming the CLI failure. The default is `error`: a failed off-peak run stops and spends nothing, rather than quietly moving the work onto metered billing.

### `m4_route_status`

Read-only. Reports the local clock, the window, the transport the next `m4_delegate` call would use, when that changes, whether the MiniMax Code CLI resolves on `PATH` and how it would be launched, a count of withheld environment variables (names only, never values), and whether `minimax-cn`'s `MiniMax-M4` model resolves together with the reasoning depths it offers.

## Requirements

- **Runtime**: DeepSeek Harness 0.4.0-rc.1 (or another 0.4.x release) on Node.js ≥ 22.19.0. The manifest declares `engines.dsh: "^0.4.0-rc.1"`; older 0.1.x–0.3.x releases are no longer declared.
- **CLI branch**: the official MiniMax Code CLI (`@minimax-ai/code`, binary `mcode`) installed and signed in once. Its non-interactive flags live in `mcodeArgs`. Version 0.8.3 is verified with the headless form `mcode exec --input - --model minimax/{model} --effort {effort} --output-format text` and the task sent on stdin (`mcodePromptVia: stdin`). That is the built-in default. Verify with `mcode --help` and adjust the template if a CLI version names those flags differently.
- **API branch**: the `minimax-cn` provider configured in the profile with a credential (`apiKeyEnv: MINIMAX_CN_API_KEY` by default) and a `MiniMax-M4` entry in that route's model list. Add that model through the normal **Settings → Models** path rather than by hand-editing profile files; `m4_route_status` reports a failure to resolve the model instead of guessing.

## Self-check

```
node test/selftest.mjs
```

22 offline checks: window boundaries across midnight, the environment allowlist and withholding, redaction of each credential shape, argument-templating, a fake `.cmd` launcher under a path with spaces, refusal of `cmd.exe` metacharacters, stdin delivery, credential isolation inside a real child process, timeout enforcement and cancellation. It uses a temporary fake launcher and touches no real CLI and no credential.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `windowStart` / `windowEnd` | `23:00` / `09:00` | Discounted window on the local clock. |
| `mcodeCommand` | `mcode` | CLI executable, bare name or absolute path. |
| `mcodeArgs` | `['exec', '--input', '-', '--model', 'minimax/{model}', '--effort', '{effort}', '--output-format', 'text']` | Argument template; placeholders `{prompt}`, `{model}`, `{effort}`. Never put a credential here. |
| `mcodePromptVia` | `stdin` | `stdin` always writes the task to the child's stdin; `argv` substitutes `{prompt}` into the arguments. |
| `mcodeCwd` | empty | Working directory for the CLI run. |
| `mcodeTimeoutMs` | `1800000` | Wall clock for one CLI run. |
| `mcodeEnv` | `{}` | Extra environment variables for the CLI child; credential-shaped names are dropped. |
| `serializeCliRuns` | `true` | Run one CLI process at a time. |
| `apiProvider` | `minimax-cn` | Harness LLM route used outside the window. |
| `apiModel` | `MiniMax-M4` | Model id, on both routes. |
| `apiReasoningEffort` | `max` | Reasoning depth, on both routes. |
| `apiMode` | `agent` | Subagent with tools, or one direct call. |
| `subagentProvider` | `spawn` | Registered subagent provider for `agent` mode. |
| `onCodeFailure` | `error` | `error` stops and spends nothing; `api` retries on paid billing and marks the result degraded. |
