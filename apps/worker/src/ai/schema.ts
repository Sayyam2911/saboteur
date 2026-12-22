import type { JsonValue } from "@saboteur/shared";

/** The small JSON Schema subset Saboteur uses for Tirion's structured output. */
export interface Schema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: Schema;
  enum?: JsonValue[];
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
}

/**
 * The same schema without length and count limits, which `tirion --output-schema` refuses. The
 * limits are stated in the role instructions and still checked on the answer by `validate`.
 */
export function withoutLimits(schema: Schema): Schema {
  const { maxItems: _items, minLength: _min, maxLength: _max, properties, items, ...rest } = schema;
  return {
    ...rest,
    ...(properties && { properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, withoutLimits(v)])) }),
    ...(items && { items: withoutLimits(items) }),
  };
}

/** Returns a list of problems; empty means the value matches. */
export function validate(schema: Schema, value: unknown, path = "$"): string[] {
  const errors: string[] = [];
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
    return errors;
  }
  if (schema.type) {
    const ok =
      schema.type === "integer"
        ? Number.isInteger(value)
        : schema.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : actual === schema.type;
    if (!ok) {
      errors.push(`${path}: expected ${schema.type}, got ${actual}`);
      return errors;
    }
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: too short`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: too long`);
  }
  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => errors.push(...validate(schema.items as Schema, v, `${path}[${i}]`)));
  }
  if (actual === "object" && schema.properties) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in obj)) errors.push(`${path}.${key}: missing`);
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (key in obj) errors.push(...validate(sub, obj[key], `${path}.${key}`));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) if (!(key in schema.properties)) errors.push(`${path}.${key}: not allowed`);
    }
  }
  return errors;
}
