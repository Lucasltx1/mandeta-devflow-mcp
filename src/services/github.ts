export function githubPullRequestUrl(value: unknown): string | null {
  if (typeof value !== "string" ||
      !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(value)) return null;
  const url = new URL(value);
  return url.href === value ? value : null;
}
