// Test-only: the few JSON Schema rules the published wake-up payload uses (type, enum, minimum, properties,
// required, additionalProperties, items), so a test can check every body Postern posts against the stored
// schema without a new dependency. Imported ONLY from *.test.ts files.

type Schema = {
  type?: string;
  enum?: readonly unknown[];
  minimum?: number;
  properties?: Record<string, Schema>;
  required?: readonly string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
};

/** The ways `value` breaks `schema` (empty: it holds), with a path for each. */
export function schemaErrors(schema: Schema, value: unknown, path = "$"): string[] {
  const out: string[] = [];
  const t = schema.type;
  const isObj = typeof value === "object" && value !== null && !Array.isArray(value);
  if (t === "object" && !isObj) return [`${path}: not an object`];
  if (t === "array" && !Array.isArray(value)) return [`${path}: not an array`];
  if (t === "string" && typeof value !== "string") return [`${path}: not a string`];
  if (t === "boolean" && typeof value !== "boolean") return [`${path}: not a boolean`];
  if (t === "integer" && !(typeof value === "number" && Number.isInteger(value))) return [`${path}: not an integer`];
  if (schema.enum && !schema.enum.includes(value)) out.push(`${path}: not one of ${JSON.stringify(schema.enum)}`);
  if (schema.minimum !== undefined && typeof value === "number" && value < schema.minimum) out.push(`${path}: below ${schema.minimum}`);
  if (isObj) {
    const o = value as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!(k in o)) out.push(`${path}.${k}: missing`);
    for (const [k, v] of Object.entries(o)) {
      const p = schema.properties?.[k];
      if (p) out.push(...schemaErrors(p, v, `${path}.${k}`));
      else if (schema.additionalProperties === false) out.push(`${path}.${k}: not allowed`);
      else if (typeof schema.additionalProperties === "object") out.push(...schemaErrors(schema.additionalProperties, v, `${path}.${k}`));
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => out.push(...schemaErrors(schema.items!, v, `${path}[${i}]`)));
  return out;
}

const EVENT_BODY: Schema = {
  type: "object",
  properties: { eventId: { type: "string" }, name: { type: "string", enum: ["changes.matched", "connections.health"] }, timestamp: { type: "string" }, data: { type: "object" }, cursor: { type: "string" } },
  required: ["eventId", "name", "timestamp", "data", "cursor"],
  additionalProperties: false,
};
const VERIFICATION_BODY: Schema = { type: "object", properties: { type: { type: "string", enum: ["verification"] }, challenge: { type: "string" } }, required: ["type", "challenge"], additionalProperties: false };
const TERMINATED_BODY: Schema = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["terminated"] },
    error: { type: "object", properties: { code: { type: "integer" }, message: { type: "string" } }, required: ["code", "message"], additionalProperties: false },
  },
  required: ["type", "error"],
  additionalProperties: false,
};

/**
 * The ways one body Postern posted to a callback breaks what is published: a verification, a `terminated`,
 * or an event whose `data` holds to the published payload schema (`count` at least 1 among the rest).
 */
export function postedBodyErrors(body: string, payloadSchema: Schema): string[] {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return ["$: not JSON"];
  }
  const type = (v as { type?: unknown } | null)?.type;
  if (type === "verification") return schemaErrors(VERIFICATION_BODY, v);
  if (type === "terminated") return schemaErrors(TERMINATED_BODY, v);
  return [...schemaErrors(EVENT_BODY, v), ...schemaErrors(payloadSchema, (v as { data?: unknown }).data, "$.data")];
}
