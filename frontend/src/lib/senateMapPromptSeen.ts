// Remembers that an account was asked for its address after Michigan's Senate
// map changed, so the saved ballot page asks only once. localStorage, keyed by
// account id, like welcomeSeen.ts.

const KEY_PREFIX = "voteapp:mi-senate-2027-prompt-seen:";

export function hasSeenSenateMapPrompt(accountId: string): boolean {
  try {
    return window.localStorage.getItem(KEY_PREFIX + accountId) === "1";
  } catch {
    // Storage unavailable: it could never be remembered, so don't ask.
    return true;
  }
}

export function markSenateMapPromptSeen(accountId: string): void {
  try {
    window.localStorage.setItem(KEY_PREFIX + accountId, "1");
  } catch {
    // Best effort.
  }
}
