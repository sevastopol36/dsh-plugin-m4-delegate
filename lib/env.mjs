/**
 * The environment a child process may see.
 *
 * A delegated CLI must not inherit this harness process' whole environment: it
 * would hand every provider credential, proxy token and session secret to a
 * third-party binary. Only the operating-system variables a launcher needs to
 * find its interpreter and its own configuration directory are forwarded, and
 * anything whose name looks like a credential is dropped even if configured.
 */

/** Variables a launcher needs to resolve executables, temp files and the user profile. */
const OS_ENV_KEYS = new Set([
  'path',
  'pathext',
  'systemroot',
  'systemdrive',
  'windir',
  'comspec',
  'temp',
  'tmp',
  'home',
  'userprofile',
  'homedrive',
  'homepath',
  'appdata',
  'localappdata',
  'programdata',
  'programfiles',
  'programfiles(x86)',
  'username',
  'userdomain',
  'lang',
  'lc_all',
  'lang',
  'tz',
  'term',
  'shell',
  'number_of_processors',
]);

/** Name shapes that identify a credential regardless of who declared them. */
const SECRET_NAME = /(key|token|secret|passw|credential|auth|cookie|session|signature|private)/i;

/**
 * Build the child environment.
 *
 * @param {Record<string, string>} [extra] - explicitly configured additions.
 * @param {Record<string, string>} [source] - environment to filter (defaults to the process').
 * @returns {Record<string, string>} the child environment.
 */
export function childEnvironment(extra = {}, source = process.env) {
  const env = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (!OS_ENV_KEYS.has(name.toLowerCase())) continue;
    env[name] = value;
  }
  for (const [name, value] of Object.entries(extra ?? {})) {
    if (value === undefined) continue;
    if (SECRET_NAME.test(name)) continue;
    env[name] = value;
  }
  return env;
}

/** Names that were withheld from a child, for a status report that names no value. */
export function withheldVariableNames(extra = {}, source = process.env) {
  const kept = new Set(Object.keys(childEnvironment(extra, source)).map((name) => name.toLowerCase()));
  return Object.keys(source).filter((name) => !kept.has(name.toLowerCase())).sort();
}
