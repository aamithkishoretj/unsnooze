/**
 * The only GitHub account unsnooze may push to or open pull requests on. It lives in code, not in the
 * config, so no config mistake can aim a night's work at an upstream repository.
 */
export const ALLOWED_OWNER = "aamithkishoretj";

export interface OwnedRepo {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
}

export class ForbiddenRepoError extends Error {
  override readonly name = "ForbiddenRepoError";
  constructor(repo: string) {
    super(`refused: ${JSON.stringify(repo)} is not a repository owned by ${ALLOWED_OWNER}`);
  }
}

/** Every push, pull request and pull request update goes through this first. */
export function assertOwnedRepo(repo: string): OwnedRepo {
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(repo);
  const owner = match?.[1];
  const name = match?.[2];
  if (owner !== ALLOWED_OWNER || name === undefined || /^\.+$/.test(name)) throw new ForbiddenRepoError(repo);
  return { owner, name, fullName: `${owner}/${name}` };
}

/** The only way a push address is built: from a repo that passed the guard. */
export function pushUrl(repo: string): string {
  return `https://github.com/${assertOwnedRepo(repo).fullName}.git`;
}
