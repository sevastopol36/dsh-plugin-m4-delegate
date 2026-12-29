/**
 * dsh-plugin-m4-delegate
 *
 * One delegation entry point whose transport changes with the local clock:
 *
 *   - inside the MiniMax Code off-peak window (23:00-09:00 by default, when
 *     MiniMax Code charges half the usual quota) the work goes to the locally
 *     installed MiniMax Code CLI;
 *   - outside it the work goes to DeepSeek Harness' own `minimax-cn` route.
 *
 * Both routes are pinned to MiniMax-M4 with reasoning depth `max`; the model is
 * never inherited from the calling session or from a child default.
 *
 * Scope contract: this plugin reads no credential, writes no file outside its
 * own package, changes no harness or CLI configuration, and hands a child
 * process only the minimal OS environment (see env.mjs). Everything it reports
 * passes through redact.mjs first.
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import { findExecutable, runMiniMaxCode } from './cli.mjs';
import { reasoningPlan } from './capability.mjs';
import { withheldVariableNames } from './env.mjs';
import { redact } from './redact.mjs';
import { describeOffset, formatLocal, scheduleFacts } from './window.mjs';

const name = 'dsh-plugin-m4-delegate';
const inject = ['tools'];

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const Config = z.object({
  windowStart: z
    .string()
    .default('23:00')
    .description('Start of the discounted MiniMax Code window, local time "HH:MM"'),
  windowEnd: z
    .string()
    .default('09:00')
    .description('End of the discounted MiniMax Code window, local time "HH:MM"'),
  mcodeCommand: z
    .string()
    .default('mcode')
    .description('MiniMax Code CLI executable: a bare name resolved on PATH, or an absolute path'),
  mcodeArgs: z
    .array(z.string())
    .default(['exec', '--input', '-', '--model', 'minimax/{model}', '--effort', '{effort}', '--output-format', 'text'])
    .description(
      'Argument template for one non-interactive CLI run. Placeholders: {prompt} (else the prompt goes to stdin), {model}, {effort}. Never put a credential here: it would appear in the command line.',
    ),
  mcodePromptVia: z
    .string()
    .default('stdin')
    .description("'argv' substitutes {prompt} into the arguments; 'stdin' always writes the prompt to the child's stdin"),
  mcodeCwd: z
    .string()
    .default('')
    .description("Working directory for the CLI; empty means the delegate call's cwd, else the harness process cwd"),
  mcodeTimeoutMs: z.number().default(1800000).description('Wall clock for one CLI run, in milliseconds'),
  mcodeEnv: z
    .dict(z.string())
    .default({})
    .description(
      'Extra environment variables for the CLI child. Only these are added to the minimal OS environment; anything whose name reads as a credential is dropped.',
    ),
  serializeCliRuns: z
    .boolean()
    .default(true)
    .description('Run at most one MiniMax Code CLI process at a time, so concurrent delegations queue instead of racing'),
  apiProvider: z.string().default('minimax-cn').description('DeepSeek Harness LLM provider route used outside the window'),
  apiModel: z.string().default('MiniMax-M4').description('Model id used by both routes'),
  apiReasoningEffort: z.string().default('max').description('Reasoning depth requested on both routes'),
  apiReasoningFallback: z
    .string()
    .default('error')
    .description(
      "When the route cannot offer apiReasoningEffort: 'error' (default) fails with the exact configuration gap; 'omit' runs at the route default and marks the result",
    ),
  apiMode: z
    .string()
    .default('agent')
    .description("'agent' runs a real DSH subagent with tools; 'ask' makes one direct model call with no tools"),
  subagentProvider: z.string().default('spawn').description('Registered subagent provider used for agent mode'),
  onCodeFailure: z
    .string()
    .default('error')
    .description(
      "When the MiniMax Code route fails: 'error' (default) surfaces the failure and spends nothing; 'api' retries the same work on the paid API route and marks the result degraded",
    ),
});

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

const stringOut = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

function budget(exec, timeoutMs) {
  const parts = [AbortSignal.timeout(timeoutMs)];
  if (exec?.signal) parts.unshift(exec.signal);
  return AbortSignal.any(parts);
}

/** Route facts for this instant, or a thrown error naming the malformed window. */
function routingFor(config, now = new Date()) {
  const facts = scheduleFacts(now, config.windowStart, config.windowEnd);
  if (facts === null) {
    throw new Error(
      `m4-delegate: invalid discount window "${config.windowStart}"-"${config.windowEnd}" (need two different "HH:MM" values)`,
    );
  }
  return facts;
}

function textOfBlocks(blocks) {
  const parts = [];
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/** One CLI process at a time: the Code runtime is single-owner on this machine. */
function makeSerializer() {
  let chain = Promise.resolve();
  return (task) => {
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

// ---------------------------------------------------------------------------
// API route: a real subagent, or one direct model call
// ---------------------------------------------------------------------------

/** Ask the route which reasoning depths it actually offers, then decide. */
async function reasoningForRoute(ctx, config) {
  const llm = ctx.get('llm');
  if (llm === undefined) throw new Error('m4-delegate: the llm service is unavailable; cannot verify the route');
  let info;
  try {
    info = await llm.resolveModelInfo(config.apiProvider, config.apiModel);
  } catch (error) {
    throw new Error(
      `m4-delegate: cannot resolve ${config.apiProvider}/${config.apiModel}: ${redact(error instanceof Error ? error.message : String(error), 500)}`,
    );
  }
  const offered = info.reasoning?.efforts?.map((effort) => effort.id) ?? [];
  return reasoningPlan(offered, config.apiReasoningEffort, config.apiReasoningFallback);
}

async function runApiAgent(ctx, config, args, exec, effort) {
  if (args.mode === 'ask') return runApiAsk(ctx, config, args, exec, effort);
  const subagents = ctx.get('subagents');
  const route = {
    provider: config.apiProvider,
    model: config.apiModel,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  };

  if (subagents !== undefined && typeof subagents.startActivation === 'function' && exec.agent !== undefined) {
    let activation;
    try {
      activation = await subagents.startActivation({
        provider: config.subagentProvider,
        label: args.description ?? 'M4 delegate',
        prompt: [{ type: 'text', text: args.prompt }],
        parent: exec.agent,
        signal: exec.signal,
        delivery: 'caller',
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
        agentOptions: route,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // A provider the session is not authorized to spawn must not lose the
      // task: one direct call needs no child session, so keep the note visible.
      const fallback = await runApiAsk(ctx, config, args, exec, effort);
      return {
        ...fallback,
        note: `subagent unavailable (${redact(detail, 400)}); answered with one direct call instead`,
      };
    }
    try {
      const result = await activation.result;
      return {
        kind: 'agent',
        subagent: activation.name,
        stopReason: result.stopReason,
        output: textOfBlocks(result.output),
        diagnostic: result.diagnostic === undefined ? undefined : redact(result.diagnostic, 800),
      };
    } finally {
      await activation.dispose?.();
    }
  }

  return runApiAsk(ctx, config, args, exec, effort);
}

async function runApiAsk(ctx, config, args, exec, effort) {
  const llm = ctx.get('llm');
  if (llm === undefined) throw new Error('m4-delegate: the llm service is unavailable; cannot reach the minimax-cn route');

  const request = {
    provider: config.apiProvider,
    model: config.apiModel,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
    messages: [{ role: 'user', content: [{ type: 'text', text: args.prompt }] }],
    signal: exec.signal,
  };
  if (args.system !== undefined) request.system = args.system;

  let text = '';
  let failure;
  let usage;
  for await (const chunk of llm.stream(request)) {
    if (chunk.type === 'text-delta') text += chunk.text;
    else if (chunk.type === 'usage') usage = chunk.usage;
    else if (chunk.type === 'finish') {
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') failure = chunk.reason.failure;
    }
  }
  if (failure !== undefined) {
    throw new Error(
      `m4-delegate: ${config.apiProvider}/${config.apiModel} request failed (${redact(failure.code ?? 'unknown', 80)}): ${redact(failure.message, 800)}`,
    );
  }
  return { kind: 'ask', output: text.trim(), usage };
}

// ---------------------------------------------------------------------------
// MiniMax Code route
// ---------------------------------------------------------------------------

function runCodeRouteUnserialized(config, args, exec) {
  const located = findExecutable(config.mcodeCommand);
  if (located === null) {
    return Promise.reject(
      new Error(
        `m4-delegate: MiniMax Code CLI "${config.mcodeCommand}" was not found on PATH. ` +
          'Install the official CLI (npm i -g @minimax-ai/code) and sign in once, then set mcodeCommand to its path.',
      ),
    );
  }

  const timeoutMs = Math.min(
    args.timeout_seconds === undefined ? config.mcodeTimeoutMs : args.timeout_seconds * 1000,
    config.mcodeTimeoutMs,
  );
  const cwd = args.cwd ?? (config.mcodeCwd === '' ? undefined : config.mcodeCwd);

  return runMiniMaxCode({
    command: located.path,
    commandKind: located.kind,
    template: config.mcodeArgs,
    prompt: args.prompt,
    model: config.apiModel,
    effort: config.apiReasoningEffort,
    cwd,
    env: config.mcodeEnv ?? {},
    timeoutMs,
    promptVia: config.mcodePromptVia,
    signal: budget(exec, timeoutMs + 15000),
  }).then((result) => {
    if (result.code !== 0) {
      const detail = redact(result.stderr, 800) || redact(result.stdout, 800) || '(no output)';
      throw new Error(
        `m4-delegate: MiniMax Code CLI exited with ${result.code ?? result.signal} after ${result.durationMs}ms\n` +
          `command: ${redact(result.commandLine, 400)}\n${detail}`,
      );
    }
    if (result.stdout.trim() === '') {
      throw new Error(
        `m4-delegate: MiniMax Code CLI produced no output\ncommand: ${redact(result.commandLine, 400)}\n${redact(result.stderr, 400)}`,
      );
    }
    return {
      kind: 'cli',
      output: result.stdout.trim(),
      commandLine: redact(result.commandLine, 400),
      durationMs: result.durationMs,
      truncated: result.truncated,
    };
  });
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

function apply(ctx, config) {
  const pinned = `${config.apiProvider}/${config.apiModel} · reasoning ${config.apiReasoningEffort}`;
  const serialize = config.serializeCliRuns === false ? (task) => task() : makeSerializer();
  const runCodeRoute = (args, exec) => serialize(() => runCodeRouteUnserialized(config, args, exec));

  // Every registration lives on this plugin's fiber, so an unload or hot swap
  // removes it instead of leaving a duplicate row behind.
  const registerTool = (definition) => ctx.effect(() => ctx.tools.register(definition));

  const systemPrompt = ctx.get('systemPrompt');
  if (systemPrompt !== undefined) {
    ctx.effect(() =>
      systemPrompt.section({
        name: 'm4-delegate',
        order: 143,
        text: () =>
          [
            '## MiniMax M4 delegation',
            '',
            `\`m4_delegate\` hands one self-contained task to MiniMax M4 with reasoning depth \`${config.apiReasoningEffort}\`.`,
            `- ${config.windowStart}-${config.windowEnd} local time: the work runs on the local MiniMax Code CLI, where MiniMax Code charges half quota.`,
            `- Outside that window: the work runs on DeepSeek Harness' \`${config.apiProvider}\` route.`,
            'The route is chosen from the local clock; pass `route: "code"` or `route: "api"` to override it deliberately.',
            '`m4_route_status` reports the current window, the route the next call would take, the next switch time, and whether both routes are reachable.',
          ].join('\n'),
      }),
    );
  }

  // -------------------------------------------------------------------------
  // m4_delegate
  // -------------------------------------------------------------------------
  registerTool(
    defineTool({
      name: 'm4_delegate',
      description:
        `Delegate one self-contained task to MiniMax M4 (pinned to ${pinned}). ` +
        `Inside ${config.windowStart}-${config.windowEnd} local time it runs on the local MiniMax Code CLI (half quota); ` +
        `outside it runs on DeepSeek Harness' ${config.apiProvider} route. ` +
        'Mode "agent" runs a real subagent with tools; mode "ask" is a single tool-less model call. ' +
        'The task does not see this conversation, so include everything it needs.',
      parameters: {
        prompt: { type: 'string', required: true, description: 'The complete, self-contained task for M4' },
        description: {
          type: 'string',
          description: 'Short label (3-5 words) used for the subagent name and the CLI log line',
        },
        mode: { type: 'string', description: "'agent' (default) runs a subagent with tools; 'ask' makes one direct model call" },
        route: {
          type: 'string',
          description: `'auto' (default) follows the clock; 'code' forces the MiniMax Code CLI; 'api' forces ${config.apiProvider}`,
        },
        cwd: { type: 'string', description: 'Working directory for the delegated run; omitted inherits this session' },
        timeout_seconds: {
          type: 'number',
          description: `Wall clock for the MiniMax Code CLI run in seconds (capped at ${Math.round(config.mcodeTimeoutMs / 1000)})`,
        },
      },
      output: stringOut,
      timeoutMs: 60 * 60 * 1000,
      presentCall(args) {
        return {
          card: 'generic',
          title: `M4 delegate: ${args.description ?? String(args.prompt).slice(0, 48)}`,
          kind: 'execute',
          rawInput: args.description ?? String(args.prompt).slice(0, 120),
        };
      },
      async execute(args, exec) {
        const startedAt = Date.now();
        const facts = routingFor(config);
        const requested = String(args.route ?? 'auto').toLowerCase();
        const route = requested === 'code' || requested === 'api' ? requested : facts.inside ? 'code' : 'api';
        const mode = String(args.mode ?? config.apiMode).toLowerCase() === 'ask' ? 'ask' : 'agent';
        const degraded = [];

        const report = (payload) =>
          JSON.stringify(
            {
              route,
              why:
                requested === 'auto'
                  ? `${facts.phase}: local time ${facts.nowLabel} is ${facts.inside ? 'inside' : 'outside'} ${facts.windowLabel}`
                  : `route "${requested}" was requested explicitly`,
              model: config.apiModel,
              reasoning_effort: config.apiReasoningEffort,
              duration_ms: Date.now() - startedAt,
              ...payload,
            },
            null,
            2,
          );

        if (route === 'code') {
          try {
            const result = await runCodeRoute(args, exec);
            return report({
              transport: 'minimax-code-cli',
              command: result.commandLine,
              cli_duration_ms: result.durationMs,
              truncated: result.truncated || undefined,
              output: result.output,
            });
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            if (String(config.onCodeFailure).toLowerCase() !== 'api') throw error;
            degraded.push(`MiniMax Code route failed: ${redact(detail, 800)}`);
          }
        }

        const plan = await reasoningForRoute(ctx, config);
        const api = await runApiAgent(ctx, config, { ...args, mode }, exec, plan.effort);
        const notes = [plan.note, api.note].filter((entry) => entry !== undefined);
        return report({
          reasoning_effort: plan.effort ?? 'route default (not pinned)',
          transport: api.kind === 'agent' ? `subagent:${config.subagentProvider}` : 'direct-call',
          ...(api.subagent === undefined ? {} : { subagent: api.subagent }),
          ...(api.stopReason === undefined ? {} : { stop_reason: api.stopReason }),
          ...(notes.length === 0 ? {} : { note: notes.join('; ') }),
          ...(api.diagnostic === undefined ? {} : { diagnostic: api.diagnostic }),
          ...(api.usage === undefined ? {} : { usage: api.usage }),
          ...(degraded.length === 0 ? {} : { degraded }),
          output: api.output,
        });
      },
    }),
  );

  // -------------------------------------------------------------------------
  // m4_route_status
  // -------------------------------------------------------------------------
  registerTool(
    defineTool({
      name: 'm4_route_status',
      description:
        'Read-only view of the M4 delegation routes: the local clock and discount window, which transport the next ' +
        'm4_delegate call would use, when that changes, whether the MiniMax Code CLI is installed, and whether the ' +
        'minimax-cn model resolves with its available reasoning depths. Reports no credential value.',
      parameters: {},
      output: stringOut,
      presentCall() {
        return { card: 'generic', title: 'M4 route status', kind: 'read' };
      },
      async execute() {
        const now = new Date();
        const facts = scheduleFacts(now, config.windowStart, config.windowEnd);
        const lines = ['M4 delegation routes'];

        if (facts === null) {
          lines.push(`- discount window: INVALID ("${config.windowStart}"-"${config.windowEnd}"); m4_delegate will refuse to route`);
        } else {
          lines.push(`- local time: ${facts.nowLabel}`);
          lines.push(`- discount window: ${facts.windowLabel}`);
          lines.push(`- current phase: ${facts.phase}`);
          lines.push(
            `- next m4_delegate call: ${facts.inside ? 'MiniMax Code CLI' : `${config.apiProvider} API`} ` +
              `(${facts.nextLabel}, in ${describeOffset(facts.minutesUntilChange * 60000)})`,
          );
          lines.push(
            `- following switch: ${facts.inside ? `${config.apiProvider} API` : 'MiniMax Code CLI'} at ${formatLocal(facts.nextChange)}`,
          );
        }

        const located = findExecutable(config.mcodeCommand);
        lines.push(
          located === null
            ? `- MiniMax Code CLI: NOT FOUND ("${config.mcodeCommand}" is not on PATH)`
            : `- MiniMax Code CLI: ${located.path} (${located.kind === 'script' ? 'script launcher' : 'native'})`,
        );
        lines.push(`- CLI command template: ${[config.mcodeCommand, ...(config.mcodeArgs ?? [])].join(' ')}`);
        if (config.mcodePromptVia === 'argv' && !(config.mcodeArgs ?? []).some((token) => token.includes('{prompt}'))) {
          lines.push('- CLI prompt delivery: stdin (no {prompt} slot in the template)');
        } else {
          lines.push(`- CLI prompt delivery: ${config.mcodePromptVia}`);
        }
        lines.push(`- CLI runs serialized: ${config.serializeCliRuns === false ? 'no' : 'yes'}`);
        const withheld = withheldVariableNames(config.mcodeEnv ?? {}).length;
        lines.push(`- CLI child environment: minimal OS variables plus ${Object.keys(config.mcodeEnv ?? {}).length} configured; ${withheld} inherited variable(s) withheld`);
        lines.push(
          `- pinned model: ${config.apiModel} · reasoning ${config.apiReasoningEffort} · mode ${config.apiMode} · subagent provider ${config.subagentProvider}`,
        );
        lines.push('- credentials: this plugin reads none; the API route resolves its key inside the harness adapter');

        const llm = ctx.get('llm');
        if (llm === undefined) {
          lines.push('- minimax-cn route: llm service unavailable');
        } else {
          try {
            const info = await llm.resolveModelInfo(config.apiProvider, config.apiModel);
            const efforts = info.reasoning?.efforts?.map((effort) => effort.id) ?? [];
            lines.push(
              `- API route: ${config.apiProvider}/${config.apiModel} resolves` +
                (info.context?.contextWindow === undefined ? '' : ` · context ${info.context.contextWindow}`) +
                (efforts.length === 0 ? ' · no reasoning efforts offered' : ` · reasoning depths ${efforts.join(', ')}`),
            );
            if (!efforts.includes(config.apiReasoningEffort)) {
              lines.push(`  WARNING: "${config.apiReasoningEffort}" is not offered; the call would be rejected`);
            }
          } catch (error) {
            lines.push(
              `- API route: FAILED to resolve ${config.apiProvider}/${config.apiModel}: ${redact(error instanceof Error ? error.message : String(error), 400)}`,
            );
          }
        }

        return redact(lines.join('\n'));
      },
    }),
  );
}

export { Config, apply, inject, name };
