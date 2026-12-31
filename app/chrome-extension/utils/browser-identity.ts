const KEY = 'browserpaw_browser_instance_id';
const PROFILE_KEY = 'browserpaw_profile_scope';
let pending: Promise<string> | undefined;
let pendingProfile: Promise<string> | undefined;

export function getBrowserProfileScope(): Promise<string> {
  pendingProfile ??= (async () => {
    const stored = await chrome.storage.local.get(PROFILE_KEY);
    const scope = stored?.[PROFILE_KEY];
    if (typeof scope === 'string' && /^[a-f0-9-]{36}$/i.test(scope)) return scope;
    const id = crypto.randomUUID();
    await chrome.storage.local.set({ [PROFILE_KEY]: id });
    return id;
  })().catch((error) => {
    pendingProfile = undefined;
    throw error;
  });
  return pendingProfile;
}

/** storage.session survives worker suspension, but never a new browser session. */
export function getBrowserInstanceId(): Promise<string> {
  if (!pending) {
    pending = (async () => {
      const stored = await chrome.storage.session.get(KEY);
      if (typeof stored[KEY] === 'string' && stored[KEY]) return stored[KEY];
      const id = crypto.randomUUID();
      await chrome.storage.session.set({ [KEY]: id });
      return id;
    })().catch((error) => {
      pending = undefined;
      throw error;
    });
  }
  return pending;
}
