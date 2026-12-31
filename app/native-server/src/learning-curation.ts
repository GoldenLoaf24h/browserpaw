export interface AgentCuration {
  by: 'agent';
  summary: string;
  suggestionIds?: string[];
  analyzedAt?: string;
}

const CURATION_SUGGESTION_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,64}$/;

export function parseAgentCuration(input: unknown): AgentCuration {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Recipe curation must be an object with by: "agent" and summary.');
  }
  const rawCuration = input as Record<string, unknown>;
  if (rawCuration.by !== 'agent') {
    throw new Error('Recipe curation.by must be "agent".');
  }
  if (
    typeof rawCuration.summary !== 'string' ||
    !rawCuration.summary.trim() ||
    rawCuration.summary.trim().length > 500
  ) {
    throw new Error('Recipe curation.summary must be a non-empty string up to 500 characters.');
  }
  const curation: AgentCuration = {
    by: 'agent',
    summary: rawCuration.summary.trim(),
  };
  if (rawCuration.suggestionIds !== undefined) {
    if (
      !Array.isArray(rawCuration.suggestionIds) ||
      rawCuration.suggestionIds.length > 24 ||
      rawCuration.suggestionIds.some(
        (entry) => typeof entry !== 'string' || !CURATION_SUGGESTION_ID_PATTERN.test(entry),
      )
    ) {
      throw new Error('Recipe curation.suggestionIds must be an array of up to 24 suggestion IDs.');
    }
    curation.suggestionIds = [...new Set(rawCuration.suggestionIds)];
  }
  if (rawCuration.analyzedAt !== undefined) {
    if (
      typeof rawCuration.analyzedAt !== 'string' ||
      Number.isNaN(Date.parse(rawCuration.analyzedAt))
    ) {
      throw new Error('Recipe curation.analyzedAt must be a valid ISO timestamp.');
    }
    curation.analyzedAt = rawCuration.analyzedAt;
  }
  return curation;
}
