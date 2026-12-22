import { z } from 'zod';

export const SERVICES = ['iam', 'memory', 'skills', 'router'] as const;
export type Service = (typeof SERVICES)[number];
export const NATIVE_POLICY = {
  'better-sqlite3': true,
  argon2: true,
  'msgpackr-extract': false,
} as const;
const version = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/);
const envEntry = z.object({
  name: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  component: z.enum([...SERVICES, 'launcher']),
  secret: z.boolean().default(false),
  description: z.string(),
});
export const migrationSchema = z.object({
  component: z.enum(SERVICES),
  id: z.string().min(1),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
  impact: z.enum(['fast', 'slow', 'one-way']),
  readableBy: z.string(),
  note: z.string().optional(),
});
export const releaseSchema = z.object({
  schema: z.literal(1),
  version,
  engineProtocol: z.number().int().positive(),
  engines: z.object({ node: z.string() }),
  components: z.record(z.string(), version),
  optionalComponents: z.array(z.enum(SERVICES)).default(['skills']),
  testedSdks: z.record(z.string(), version),
  minUpgradeFrom: z.record(z.string(), version),
  requiredIntermediates: z.array(version).default([]),
  newRequiredEnv: z.array(envEntry),
  newOptionalEnv: z.array(envEntry),
  removedEnv: z.array(envEntry),
  migrations: z.array(migrationSchema),
  wireCompatibility: z.record(z.string(), z.string()),
  dataCompatibility: z.record(z.string(), z.string()),
  summary: z.string(),
  notesUrl: z
    .url()
    .refine((value) => new URL(value).protocol === 'https:', 'Release notes must use HTTPS'),
  breaking: z.boolean().default(false),
});
// Keep the release type independent of the validator implementation.
export interface EnvironmentChange {
  name: string;
  component: Service | 'launcher';
  secret: boolean;
  description: string;
}
export interface Migration {
  component: Service;
  id: string;
  checksum: string;
  impact: 'fast' | 'slow' | 'one-way';
  readableBy: string;
  note?: string | undefined;
}
export interface Release {
  schema: 1;
  version: string;
  engineProtocol: number;
  engines: { node: string };
  components: Record<string, string>;
  optionalComponents: Service[];
  testedSdks: Record<string, string>;
  minUpgradeFrom: Record<string, string>;
  requiredIntermediates: string[];
  newRequiredEnv: EnvironmentChange[];
  newOptionalEnv: EnvironmentChange[];
  removedEnv: EnvironmentChange[];
  migrations: Migration[];
  wireCompatibility: Record<string, string>;
  dataCompatibility: Record<string, string>;
  summary: string;
  notesUrl: string;
  breaking: boolean;
}

/** Registry storage may reorder object keys. Arrays retain their semantic order. */
export function canonicalJson(value: unknown): string {
  const json = JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
  if (json === undefined) throw new Error('Expected a JSON value');
  return json;
}

export { compareVersions, parseVersion, satisfies } from './common.js';
