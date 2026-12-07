// Only a local-storage namespace; authentication remains server-side.
export function jobPrepDraftKey(accountId: string | null): string | null {
  return accountId ? `jobprep-draft:${encodeURIComponent(accountId)}` : null;
}
