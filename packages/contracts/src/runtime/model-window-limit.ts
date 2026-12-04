/**
 * Whether a provider failure describes a rolling per-model usage window rather
 * than exhausted account quota. Callers check this before broad quota text,
 * because provider messages often contain the phrase "usage limit".
 */
export function isModelWindowLimitFailure(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\bmodel_limit_exceeded\b/i.test(text)
    || /\b\d+\s*-?\s*hour usage limit\b/i.test(text);
}

/**
 * Read the provider-supplied instant at which a rolling model window resets.
 * Missing or malformed instants stay unknown rather than being guessed.
 */
export function readModelWindowResetAt(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = /\btry again after\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i
    .exec(text);
  return match?.[1] ?? null;
}
