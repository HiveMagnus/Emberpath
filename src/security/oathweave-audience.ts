/**
 * OATHWEAVE_AUDIENCE: the one audience Emberpath accepts on Oathweave user tokens for its admin
 * API. Unset (or blank) keeps `emberpath`. A suite v4 Agent server sets the per-server form
 * `emberpath@<serverId>`. The server ID rule is HiveCommon's link-kit rule: lowercase letters,
 * digits and single dashes, at most 48 characters, starting with a letter, not ending in a dash.
 * Another product's audience is refused, so a typo cannot make Emberpath accept its tokens.
 */
export const EMBERPATH_OATHWEAVE_AUDIENCE = 'emberpath';

const OATHWEAVE_AUDIENCE_PATTERN = /^emberpath(?:@((?!.*--)[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?))?$/u;

export const OATHWEAVE_AUDIENCE_ERROR = 'OATHWEAVE_AUDIENCE must be emberpath or emberpath@<serverId>';

export function audienceServerId(audience: string): string | undefined {
  return OATHWEAVE_AUDIENCE_PATTERN.exec(audience)?.[1];
}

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
