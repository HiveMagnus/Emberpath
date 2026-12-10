/**
 * OATHWEAVE_AUDIENCE: the one audience Emberpath accepts on Oathweave user tokens for its admin
 * API. Unset (or blank) keeps `emberpath`. A suite v4 Agent server sets the per-server form
 * `emberpath@<serverId>`. The server ID rule is HiveCommon's link-kit rule: lowercase letters,
 * digits and single dashes, at most 48 characters, not ending in a dash.
 */
export const EMBERPATH_OATHWEAVE_AUDIENCE = 'emberpath';

const OATHWEAVE_AUDIENCE_PATTERN = /^[a-z][a-z0-9-]{0,47}(?:@(?!.*--)[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?)?$/u;

export const OATHWEAVE_AUDIENCE_ERROR = 'OATHWEAVE_AUDIENCE must be one audience: a product name such as emberpath, or <product>@<serverId>';

export function isOathweaveAudience(value: string): boolean {
  return OATHWEAVE_AUDIENCE_PATTERN.test(value);
}

/** The configured audience. Throws on a value that is not one audience. */
export function oathweaveAudience(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return EMBERPATH_OATHWEAVE_AUDIENCE;
  const value = raw.trim();
  if (!isOathweaveAudience(value)) throw new Error(OATHWEAVE_AUDIENCE_ERROR);
  return value;
}
