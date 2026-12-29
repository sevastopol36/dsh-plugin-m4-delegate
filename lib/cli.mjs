/**
 * Running the MiniMax Code CLI headlessly.
 *
 * Three constraints shape this module:
 *
 * 1. The child gets a minimal environment (see env.mjs) — never this process'
 *    whole environment, which carries provider credentials.
 * 2. The argument vector is configuration, not a constant: the CLI's
 *    non-interactive flags are version-specific, so the template owns them and
 *    this module only substitutes placeholders.
 * 3. Stopping a run stops the whole process tree. `child.kill()` on Windows ends
 *    the `cmd.exe` shim and leaves the real CLI running, still holding its
 *    runtime and spending quota.
 */

import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { childEnvironment } from './env.mjs';

const OUTPUT_LIMIT = 1024 * 1024;
/** Only these two need a command interpreter; `.com` is a native executable. */
const WINDOWS_SCRIPT = /\.(cmd|bat)$/i;

/**
 * Characters a `cmd.exe /c` command line cannot carry verbatim from data:
 * `%` and `!` expand inside quotes, `^` escapes, a line break ends the command.
 * A task containing them is refused on that path rather than escaped and hoped for.
 */
const UNSAFE_FOR_SHELL = /[%!^\r\n]/;

/** Substitute the documented placeholders in one argument template. */
export function buildInvocation(template, values) {
  let carriesPrompt = false;
  const argv = (template ?? []).map((token) => {
    if (token.includes('{prompt}')) carriesPrompt = true;
    return token
      .replaceAll('{prompt}', values.prompt ?? '')
      .replaceAll('{model}', values.model ?? '')
      .replaceAll('{effort}', values.effort ?? '');
  });
  return { argv, carriesPrompt };
}

/** Quote one argument for the cmd.exe /s /c fallback used by .cmd/.bat launchers. */
function quoteForCmd(argument) {
  if (argument === '') return '""';
  if (!/[\s"&|<>^()]/.test(argument)) return argument;
  const escaped = argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Locate an executable the way the shell would, without running anything.
 * @returns {{path: string, kind: 'native'|'script'}|null}
 */
export function findExecutable(command, environment = process.env) {
  if (typeof command !== 'string' || command.trim() === '') return null;
  const candidates = [];
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    candidates.push(command);
  } else {
    const extensions =
      process.platform === 'win32' ? (environment.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
    const searchPath = `${environment.PATH ?? ''}${delimiter}${join(homedir(), '.local', 'bin')}`;
    for (const directory of searchPath.split(delimiter)) {
      if (!directory) continue;
      for (const extension of ['', ...extensions]) {
        candidates.push(join(directory, `${command}${extension}`));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    return { path: candidate, kind: WINDOWS_SCRIPT.test(candidate) ? 'script' : 'native' };
  }
  return null;
}

/** End a child and everything it started. */
function terminate(child) {
  if (child === undefined || child.pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        env: childEnvironment(),
      }).on('error', () => {});
    } catch {
      /* the fallback below still tries */
    }
  }
  try {
    child.kill();
  } catch {
    /* already gone */
  }
}

function collect(stream, state) {
  stream?.setEncoding('utf8');
  stream?.on('data', (chunk) => {
    state.text += chunk;
    if (state.text.length > OUTPUT_LIMIT) {
      state.truncated = true;
      state.text = state.text.slice(-OUTPUT_LIMIT);
    }
  });
}

/**
 * Run the MiniMax Code CLI once.
 *
 * @param {{command: string, commandKind?: 'native'|'script', template: string[], prompt: string,
 *   model: string, effort: string, cwd?: string, env?: Record<string,string>, timeoutMs: number,
 *   promptVia: 'argv'|'stdin', signal?: AbortSignal}} options
 * @returns {Promise<{stdout: string, stderr: string, code: number|null, signal: string|null,
 *   durationMs: number, commandLine: string, truncated: boolean}>}
 */
export function runMiniMaxCode(options) {
  const { command, commandKind, template, prompt, model, effort, cwd, env, timeoutMs, promptVia, signal } = options;
  const { argv, carriesPrompt } = buildInvocation(template, { prompt, model, effort });
  const sendPromptOnStdin = promptVia === 'stdin' || !carriesPrompt;
  const needsShell = commandKind === 'script';

  if (needsShell && !sendPromptOnStdin) {
    const offending = argv.find((token) => UNSAFE_FOR_SHELL.test(token));
    if (offending !== undefined) {
      return Promise.reject(
        new Error(
          `m4-delegate: "${command}" is a Windows script launcher and this task contains characters that cmd.exe ` +
            'would interpret (% ! ^ or a line break). Point mcodeCommand at the CLI executable itself, or set ' +
            "mcodePromptVia to 'stdin' so the task never reaches the command line.",
        ),
      );
    }
  }

  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timer;
    let killTimer;

    const startedAt = Date.now();
    const stdout = { text: '', truncated: false };
    const stderr = { text: '', truncated: false };
    const childEnv = childEnvironment(env);

    const detach = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      terminate(child);
      if (settled) return;
      settled = true;
      detach();
      reject(new Error('MiniMax Code CLI run was cancelled'));
    };

    const launch = () => {
      const quoted = [command, ...argv].map(quoteForCmd).join(' ');
      const windows = process.platform === 'win32';
      // `cmd /s /c` strips exactly one outer quote pair, so the whole command
      // line is wrapped once and passed verbatim: without verbatim arguments
      // Node escapes the inner quotes again and cmd.exe receives literal \" .
      const shellArgs = windows ? ['/d', '/s', '/c', `"${quoted}"`] : ['-lc', [command, ...argv].map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(' ')];
      child = needsShell
        ? spawn(windows ? (childEnv.ComSpec ?? 'cmd.exe') : '/bin/sh', shellArgs, {
            cwd: cwd || undefined,
            env: childEnv,
            stdio: 'pipe',
            windowsHide: true,
            windowsVerbatimArguments: windows,
          })
        : spawn(command, argv, {
            cwd: cwd || undefined,
            env: childEnv,
            stdio: 'pipe',
            windowsHide: true,
          });

      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        detach();
        reject(new Error(`could not start "${command}": ${error.message}`));
      });

      child.once('spawn', () => {
        if (child.stdin !== null) {
          child.stdin.on('error', () => {});
          if (sendPromptOnStdin) child.stdin.end(prompt, 'utf8');
          else child.stdin.end();
        }
        timer = setTimeout(() => {
          terminate(child);
          killTimer = setTimeout(() => terminate(child), 3000);
        }, timeoutMs);
      });

      collect(child.stdout, stdout);
      collect(child.stderr, stderr);

      child.once('close', (code, closeSignal) => {
        if (settled) return;
        settled = true;
        detach();
        resolve({
          stdout: stdout.text,
          stderr: stderr.text,
          truncated: stdout.truncated || stderr.truncated,
          code,
          signal: closeSignal,
          durationMs: Date.now() - startedAt,
          commandLine: [command, ...argv].join(' '),
        });
      });
    };

    if (signal?.aborted) {
      reject(new Error('MiniMax Code CLI run was cancelled before it started'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    launch();
  });
}
