/**
 * Whether a route can honour a pinned reasoning depth.
 *
 * A model entry that declares no reasoning efforts is served as non-reasoning,
 * and asking it for `max` fails inside the adapter with a generic
 * UNSUPPORTED_REASONING_EFFORT. This module turns that into a decision the tool
 * can explain, so a missing model declaration reads as a configuration gap
 * rather than as a broken model.
 */

/**
 * @param {readonly string[]} offered - effort ids the route advertises.
 * @param {string} wanted - the pinned depth.
 * @param {'error'|'omit'} fallback - what to do when the route cannot offer it.
 * @returns {{effort: string|undefined, note: string|undefined}} the plan.
 * @throws {Error} in `error` mode, naming the missing capability.
 */
export function reasoningPlan(offered, wanted, fallback = 'error') {
  if (offered.includes(wanted)) return { effort: wanted, note: undefined };

  const gap =
    offered.length === 0
      ? 'the route serves this model as non-reasoning (its entry declares no reasoningEfforts)'
      : `the route offers ${offered.join(', ')}`;

  if (fallback === 'omit') {
    return {
      effort: undefined,
      note: `reasoning depth "${wanted}" is unavailable on this route (${gap}); the request runs at the route default instead`,
    };
  }

  throw new Error(
    `m4-delegate: this route cannot honour reasoning depth "${wanted}": ${gap}. ` +
      `Add reasoningEfforts for the model in the route's own configuration, or set apiReasoningFallback to "omit" ` +
      `to run at the route default (which is not "${wanted}").`,
  );
}
