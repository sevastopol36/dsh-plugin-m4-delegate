/**
 * Self-check for dsh-plugin-m4-delegate. Runs offline, touches no real CLI and
 * no credential: a fake launcher stands in for MiniMax Code.
 *
 *   node test/selftest.mjs
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInvocation, findExecutable, runMiniMaxCode } from '../lib/cli.mjs';
import { reasoningPlan } from '../lib/capability.mjs';
import { childEnvironment, withheldVariableNames } from '../lib/env.mjs';
import { redact, stillLooksSecret } from '../lib/redact.mjs';
import { describeOffset, scheduleFacts } from '../lib/window.mjs';

const checks = [];
function check(label, run) {
  checks.push([label, run]);
}

// --- window -----------------------------------------------------------------

check('09:00 is outside the 23:00-09:00 window and the next switch is 23:00', () => {
  const facts = scheduleFacts(new Date('2026-12-06T09:00:00'), '23:00', '09:00');
  assert.equal(facts.inside, false);
  assert.equal(facts.minutesUntilChange, 840);
});

check('08:59 is inside the window', () => {
  const facts = scheduleFacts(new Date('2026-12-06T08:59:00'), '23:00', '09:00');
  assert.equal(facts.inside, true);
  assert.equal(facts.minutesUntilChange, 1);
});

check('02:00 the next morning is inside and ends the same day', () => {
  const facts = scheduleFacts(new Date('2026-12-07T02:00:00'), '23:00', '09:00');
  assert.equal(facts.inside, true);
  assert.equal(facts.minutesUntilChange, 420);
});

check('a malformed or empty window resolves to null instead of a guess', () => {
  assert.equal(scheduleFacts(new Date(), '09:00', '09:00'), null);
  assert.equal(scheduleFacts(new Date(), '25:00', '09:00'), null);
});

check('offsets render in hours and minutes', () => {
  assert.equal(describeOffset(13 * 3600_000 + 28 * 60_000), '13h 28m');
  assert.equal(describeOffset(90 * 60_000), '1h 30m');
});

// --- reasoning capability ---------------------------------------------------

check('a route that offers max is used at max', () => {
  assert.deepEqual(reasoningPlan(['low', 'high', 'max'], 'max', 'error'), { effort: 'max', note: undefined });
});

check('a non-reasoning route fails by default and names the configuration gap', () => {
  assert.throws(
    () => reasoningPlan([], 'max', 'error'),
    /declares no reasoningEfforts.*apiReasoningFallback/s,
  );
});

check('a non-reasoning route can run at the route default when that is explicit', () => {
  const plan = reasoningPlan([], 'max', 'omit');
  assert.equal(plan.effort, undefined);
  assert.match(plan.note, /unavailable on this route/);
});

// --- environment ------------------------------------------------------------

const fakeProcessEnv = {
  PATH: 'C:\\bin',
  SystemRoot: 'C:\\Windows',
  MINIMAX_CN_API_KEY: 'sk-TESTFIXTURE-not-real-0001',
  DEEPSEEK_API_KEY: 'sk-TESTFIXTURE-not-real-0002',
  DSH_SESSION_ID: 'session-1',
  HTTP_PROXY: 'http://user:pass@proxy',
};

check('the child environment carries OS variables only', () => {
  const env = childEnvironment({}, fakeProcessEnv);
  assert.deepEqual(Object.keys(env).sort(), ['PATH', 'SystemRoot']);
});

check('configured extras are kept but credential-shaped names are dropped', () => {
  const env = childEnvironment({ SAFE: '1', LEAKED_KEY: 'sk-TESTFIXTURE-not-real-0003' }, fakeProcessEnv);
  assert.equal(env.SAFE, '1');
  assert.equal(env.LEAKED_KEY, undefined);
});

check('withheld names are reported without their values', () => {
  const withheld = withheldVariableNames({}, fakeProcessEnv);
  assert.ok(withheld.includes('MINIMAX_CN_API_KEY'));
  assert.ok(!withheld.join(',').includes('sk-'));
});

// --- redaction --------------------------------------------------------------

check('provider keys, bearer tokens, headers and JWTs are masked', () => {
  assert.equal(stillLooksSecret(redact('key sk-TESTFIXTURE-not-real-0004 ok')), false);
  assert.match(redact('key sk-TESTFIXTURE-not-real-0004 ok'), /\*\*\*redacted\*\*\*/);
  assert.equal(stillLooksSecret(redact('Authorization: Bearer abcdefghijklmnop')), false);
  assert.equal(stillLooksSecret(redact('{"api_key":"superSecretValue123"}')), false);
  assert.equal(stillLooksSecret(redact('eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK')), false);
});

check('ordinary text and paths survive redaction unchanged', () => {
  const text = 'C:\\Program Files (x86)\\minimax\\MiniMax Code\\MiniMax Code.exe --version';
  assert.equal(redact(text), text);
  assert.equal(redact('task-manager risk-free'), 'task-manager risk-free');
});

// --- invocation -------------------------------------------------------------

check('the argument template substitutes every declared placeholder', () => {
  const { argv, carriesPrompt } = buildInvocation(['-p', '{prompt}', '--model', '{model}', '--thinking', '{effort}'], {
    prompt: 'hello world',
    model: 'MiniMax-M4',
    effort: 'max',
  });
  assert.deepEqual(argv, ['-p', 'hello world', '--model', 'MiniMax-M4', '--thinking', 'max']);
  assert.equal(carriesPrompt, true);
});

check('a template without {prompt} selects stdin delivery', () => {
  const { carriesPrompt } = buildInvocation(['--model', '{model}'], { prompt: 'x', model: 'MiniMax-M4' });
  assert.equal(carriesPrompt, false);
});

// --- spawn, capture, refuse, kill -------------------------------------------

const workdir = mkdtempSync(join(tmpdir(), 'm4-delegate-selftest-'));
// A launcher under a path with spaces, like the real install directory.
const spacedDir = join(workdir, 'Program Files (x86)', 'MiniMax Code');
mkdirSync(spacedDir, { recursive: true });
const echoScript = join(spacedDir, 'fake-mcode.cmd');
writeFileSync(echoScript, '@echo off\r\necho asked: %*\r\n', 'utf8');

check('a script launcher under a spaced path runs and its output is captured', async () => {
  const result = await runMiniMaxCode({
    command: echoScript,
    commandKind: 'script',
    template: ['-p', '{prompt}'],
    prompt: 'summarise this',
    model: 'MiniMax-M4',
    effort: 'max',
    timeoutMs: 20_000,
    promptVia: 'argv',
    env: {},
  });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /asked: -p "summarise this"/);
});

check('a task with cmd.exe metacharacters is refused on the script path', async () => {
  await assert.rejects(
    runMiniMaxCode({
      command: echoScript,
      commandKind: 'script',
      template: ['-p', '{prompt}'],
      prompt: 'expand %PATH% for me',
      model: 'MiniMax-M4',
      effort: 'max',
      timeoutMs: 20_000,
      promptVia: 'argv',
      env: {},
    }),
    /would interpret/,
  );
});

check('the same task is fine when delivered on stdin', async () => {
  const result = await runMiniMaxCode({
    command: process.execPath,
    commandKind: 'native',
    template: ['-e', 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log("stdin:"+s.trim()))'],
    prompt: 'expand %PATH% for me',
    model: 'MiniMax-M4',
    effort: 'max',
    timeoutMs: 20_000,
    promptVia: 'stdin',
    env: {},
  });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /stdin:expand %PATH% for me/);
});

check('the child does not inherit this process\' credentials', async () => {
  const result = await runMiniMaxCode({
    command: process.execPath,
    commandKind: 'native',
    template: [
      '-e',
      'const left = Object.keys(process.env).filter(k => /KEY|TOKEN|SECRET/i.test(k)); console.log(left.length === 0 ? "none" : left.join(","))',
    ],
    prompt: '',
    model: 'MiniMax-M4',
    effort: 'max',
    timeoutMs: 20_000,
    promptVia: 'stdin',
    env: {},
  });
  assert.equal(result.stdout.trim(), 'none');
});

check('a run past its wall clock is stopped instead of left running', async () => {
  const started = Date.now();
  const result = await runMiniMaxCode({
    command: process.execPath,
    commandKind: 'native',
    template: ['-e', 'setTimeout(() => {}, 120000)'],
    prompt: '',
    model: 'MiniMax-M4',
    effort: 'max',
    timeoutMs: 1200,
    promptVia: 'stdin',
    env: {},
  });
  assert.ok(Date.now() - started < 15_000, 'the run should end promptly after the timeout');
  assert.notEqual(result.code, 0);
});

check('cancellation settles the run', async () => {
  const controller = new AbortController();
  const pending = runMiniMaxCode({
    command: process.execPath,
    commandKind: 'native',
    template: ['-e', 'setTimeout(() => {}, 120000)'],
    prompt: '',
    model: 'MiniMax-M4',
    effort: 'max',
    timeoutMs: 60_000,
    promptVia: 'stdin',
    env: {},
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(pending, /cancelled/);
});

check('an absent executable resolves to null rather than throwing', () => {
  assert.equal(findExecutable('definitely-not-installed-xyz'), null);
});

// --- run --------------------------------------------------------------------

let failed = 0;
for (const [label, run] of checks) {
  try {
    await run();
    console.log(`ok    ${label}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${label}\n      ${error.message}`);
  }
}
rmSync(workdir, { recursive: true, force: true });
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
