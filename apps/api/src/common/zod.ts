import type { ZodTypeAny, z } from 'zod';
import { badRequest } from './errors';

export function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw badRequest('validation_failed', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

/**
 * Partial-update parse: validates like `parse`, then keeps only the keys present in the request body. zod 4's
 * `.partial()` still applies `.default()` values to absent keys, which would overwrite stored fields on PATCH.
 */
export function parsePatch<S extends ZodTypeAny>(schema: S, value: unknown): Partial<z.infer<S>> {
  const out = parse(schema, value) as Record<string, unknown>;
  const sent = value && typeof value === 'object' ? new Set(Object.keys(value as object)) : new Set<string>();
  return Object.fromEntries(Object.entries(out).filter(([k]) => sent.has(k))) as Partial<z.infer<S>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuid(v: string, name = 'id'): string {
  if (!UUID.test(v)) throw badRequest('invalid_id', name);
  return v;
}
