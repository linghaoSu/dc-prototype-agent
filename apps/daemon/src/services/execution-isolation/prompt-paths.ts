/**
 * The prompt is composed on the daemon host, but an isolated agent only sees
 * its subject's mount table. Host paths the prompt names (the project cwd, the
 * absolute skill-root fallback) must therefore be rewritten to the paths the
 * agent can actually open; a host path left in the prompt reads as an
 * "external directory" the agent CLI refuses.
 *
 * Replacement is literal and longest-host-first so a nested root never has
 * its prefix rewritten by a shorter one. Identity pairs are ignored.
 */
export function rewritePromptHostPaths(prompt: string, pairs: ReadonlyArray<readonly [host: string, subject: string]>): string {
  const ordered = pairs
    .filter(([host, subject]) => host.length > 1 && host !== subject)
    .sort((left, right) => right[0].length - left[0].length);
  if (ordered.length === 0) return prompt;
  // One pass over the original text: a subject path produced by an earlier
  // pair is never re-matched by a later, shorter host prefix.
  const pattern = new RegExp(ordered.map(([host]) => host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  const lookup = new Map(ordered);
  return prompt.replace(pattern, (match) => lookup.get(match) ?? match);
}
