export type PersistedSecretKind = 'skill' | 'recipe';

const CREDENTIAL_KEY =
  /^(authorization|auth|api.?key|access.?token|cookie|password|secret|token|session.?id|tab.?id|document.?id|file.?path|qr.?image(?:.?data.?url)?|qr.?base64|qr.?payload|qr.?bounds)$/i;
const QR_OR_IMAGE_DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/i;
const CREDENTIAL_VALUE =
  /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/i;
const AWS_ACCESS_KEY = /\bAKIA[0-9A-Z]{16}\b/;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i;
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
const CREDENTIAL_QUERY_PARAM =
  /(?:^|[^a-z0-9])(?:password|passwd|secret|token|api[_-]?key|apikey|key|cookie|authorization|auth|auth[_-]?token|oauth|session[_-]?id|credential)(?:$|[^a-z0-9])/i;

/**
 * Rejects credentials, ephemeral browser identity and credential-bearing URLs
 * before a skill definition or learned recipe is persisted.
 */
export function assertNoPersistedSecrets(value: unknown, kind: PersistedSecretKind): void {
  const label = kind === 'skill' ? 'skill' : 'recipe';
  const kindLabel = kind === 'skill' ? 'Skill' : 'Recipe';

  const scan = (candidate: unknown): void => {
    if (typeof candidate === 'string') {
      if (
        CREDENTIAL_VALUE.test(candidate) ||
        AWS_ACCESS_KEY.test(candidate) ||
        BEARER_TOKEN.test(candidate) ||
        JWT.test(candidate) ||
        QR_OR_IMAGE_DATA_URL.test(candidate)
      ) {
        throw new Error(`Do not persist credential-like values in a ${label}`);
      }
      try {
        const url = new URL(candidate);
        if (url.username || url.password) {
          throw new Error(`${kindLabel} URLs must not contain userinfo`);
        }
        for (const keyName of url.searchParams.keys()) {
          if (CREDENTIAL_QUERY_PARAM.test(keyName)) {
            throw new Error(
              kind === 'skill'
                ? `${kindLabel} URLs must not contain credential query parameters`
                : `Do not persist credential query parameter: ${keyName}`,
            );
          }
        }
      } catch (error) {
        if (error instanceof Error && /URLs|credential/.test(error.message)) throw error;
      }
      return;
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate) scan(item);
      return;
    }
    if (!candidate || typeof candidate !== 'object') return;
    for (const [key, item] of Object.entries(candidate)) {
      if (CREDENTIAL_KEY.test(key)) {
        throw new Error(`Do not persist credentials or ephemeral identity: ${key}`);
      }
      scan(item);
    }
  };

  scan(value);
}
