/**
 * Redaction for anything this plugin reports back.
 *
 * Tool results, errors and diagnostics travel into a session transcript that may
 * be exported or shared, so credential-shaped substrings are masked before they
 * leave the plugin. Only reported diagnostics are cleaned; a successful
 * delegation's own output is returned verbatim because it is the caller's
 * content, not the plugin's.
 */

const PATTERNS = [
  // Whole Authorization header values first, so no later rule can leave the token behind.
  [/\b(Authorization|Proxy-Authorization)\s*:\s*\S[^\r\n]*/gi, '$1: ***redacted***'],
  // Provider-style keys: sk-..., sk-ant-..., pk-..., and MiniMax' own sk- prefix.
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '$1-***redacted***'],
  // JWT / OAuth token triples.
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, '***redacted-jwt***'],
  // Authorization headers in any case.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, '$1 ***redacted***'],
  // key=value / key: value pairs whose name reads as a credential, including JSON
  // forms where a quote separates the name from the separator.
  [
    /\b([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|credential|authorization)[A-Za-z0-9_.-]*)\s*["']?\s*[:=]\s*["']?([^\s"',;*]{6,})/gi,
    '$1: ***redacted***',
  ],
];

/**
 * Mask credential-shaped substrings.
 * @param {unknown} value - text to clean; non-strings are stringified.
 * @param {number} [limit] - keep at most this many characters (tail is kept).
 * @returns {string} the cleaned text.
 */
export function redact(value, limit) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  if (limit !== undefined && text.length > limit) {
    text = `...${text.slice(-limit)}`;
  }
  return text;
}

/** Matches this module's own output markers, so they are never mistaken for a secret. */
const MARKER = /\*{3}redacted[\w-]*\*{3}/g;

/** True when the text still looks like it carries a credential (belt and braces). */
export function stillLooksSecret(value) {
  const text = String(value ?? '').replace(MARKER, '');
  return PATTERNS.some(([pattern]) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}
