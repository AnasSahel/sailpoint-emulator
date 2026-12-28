import type { SchemaNode } from "./catalog.ts";

export type Json = any;

interface Merged extends SchemaNode {
  /** True when the schema has alternatives, so unknown fields cannot be told apart from valid ones. */
  open?: boolean;
}

/** A schema that says nothing allows anything. */
const isAny = (node: Merged) => !Object.entries(node).some(([key, value]) => key !== "open" && key !== "example" && value !== undefined);
const isObject = (v: unknown): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Works on the trimmed OpenAPI schemas: shape a stored object for a response, sample one, or check one. */
export class Schemas {
  readonly #nodes: SchemaNode[];
  readonly #now: () => string;
  readonly #merged = new Map<number, Merged>();

  /** `now` gives the tenant's time, for dates that an answer needs and nobody set. */
  constructor(nodes: SchemaNode[], now: () => string) {
    this.#nodes = nodes;
    this.#now = now;
  }

  /** Folds `allOf` branches into one node. */
  get(index: number): Merged {
    const known = this.#merged.get(index);
    if (known) return known;
    const node: Merged = { ...this.#nodes[index] };
    for (const child of node.allOf ?? []) {
      const part = this.get(child);
      node.type ??= part.type;
      node.format ??= part.format;
      node.enum ??= part.enum;
      node.items ??= part.items;
      node.example ??= part.example;
      node.additionalProperties ??= part.additionalProperties;
      node.oneOf ??= part.oneOf;
      node.anyOf ??= part.anyOf;
      if (part.nullable) node.nullable = true;
      if (part.readOnly) node.readOnly = true;
      if (part.properties) node.properties = { ...part.properties, ...node.properties };
      if (part.required) node.required = [...new Set([...(node.required ?? []), ...part.required])];
    }
    node.open = Boolean(node.oneOf ?? node.anyOf);
    this.#merged.set(index, node);
    return node;
  }

  isArray(index: number | undefined): boolean {
    if (index === undefined) return false;
    const node = this.get(index);
    return (node.type ?? (node.items === undefined ? undefined : "array")) === "array";
  }

  /**
   * Makes a stored object look like the response schema: unknown fields are dropped, missing required
   * fields get a neutral value. This is how one stored role serves `/v3`, `/v2025` and `/roles/v2`.
   */
  shape(index: number | undefined, value: Json): Json {
    if (index === undefined || value === undefined || value === null) return value;
    const node = this.get(index);
    if (Array.isArray(value)) return node.items === undefined ? value : value.filter((v) => this.#fits(node.items!, v)).map((v) => this.shape(node.items, v));
    if (node.open && isObject(value) && !node.properties) {
      const variants = (node.oneOf ?? node.anyOf)!;
      if (variants.some((v) => this.check(v, value).length === 0)) return value;
      return variants.map((v) => ({ v, shaped: this.shape(v, value) })).find(({ v, shaped }) => this.check(v, shaped).length === 0)?.shaped ?? value;
    }
    if (isObject(value)) {
      // Some versions answer with a list where others answer with one object.
      if (this.isArray(index)) return [this.shape(node.items, value)];
      if (!node.properties) {
        const extra = node.additionalProperties;
        if (typeof extra !== "number") return value;
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.shape(extra, v)]));
      }
      const out: Record<string, Json> = {};
      const keepUnknown = node.open || Boolean(node.additionalProperties);
      for (const [key, v] of Object.entries(value)) {
        const child = node.properties[key];
        if (child !== undefined) {
          if (this.#fits(child, v)) out[key] = this.shape(child, v);
        } else if (keepUnknown && !key.startsWith("_")) out[key] = v;
      }
      for (const key of node.required ?? []) {
        const child = node.properties[key];
        if (out[key] === undefined && child !== undefined) out[key] = this.blank(child);
      }
      return out;
    }
    return coerce(node, value);
  }

  /** False for a null or a kind of value that a typed client could not decode. */
  #fits(index: number, value: Json): boolean {
    const node = this.get(index);
    if (value === null) return isAny(node) || Boolean(node.nullable || node.enum?.includes(null));
    if (node.open) return true;
    if (node.properties) return isObject(value);
    if (this.isArray(index)) return Array.isArray(value) || isObject(value);
    return !["string", "boolean", "integer", "number"].includes(node.type ?? "") || typeof value !== "object";
  }

  /** The most neutral value a schema allows. */
  blank(index: number): Json {
    const node = this.get(index);
    if (node.nullable) return null;
    if (node.default !== undefined) return coerce(node, node.default);
    if (node.enum?.length) return node.enum.find((v) => v !== null) ?? null;
    if (node.properties) {
      return Object.fromEntries(
        (node.required ?? []).flatMap((k) => (node.properties![k] === undefined ? [] : [[k, this.blank(node.properties![k]!)]])),
      );
    }
    if (node.open) return this.blank((node.oneOf ?? node.anyOf)![0]!);
    switch (node.type) {
      case "array":
        return [];
      case "boolean":
        return false;
      case "integer":
      case "number":
        return 0;
      case "string":
        if (node.format === "date-time") return this.#now();
        return node.example === undefined ? "" : String(node.example);
      default:
        return {};
    }
  }

  /** A fully populated value built from the examples in the spec. */
  sample(index: number | undefined, depth = 0): Json {
    if (index === undefined) return undefined;
    const node = this.get(index);
    if (node.properties && depth < 12) {
      const out: Record<string, Json> = {};
      for (const [key, child] of Object.entries(node.properties)) out[key] = this.sample(child, depth + 1);
      return out;
    }
    if (node.example !== undefined && this.check(index, coerce(node, node.example)).length === 0) return coerce(node, node.example);
    if (node.open) return this.sample((node.oneOf ?? node.anyOf)![0], depth + 1);
    if (node.items !== undefined && this.isArray(index)) {
      const item = this.sample(node.items, depth + 1);
      return item === undefined ? [] : [item];
    }
    return this.blank(index);
  }

  /** Lists the ways a value breaks its schema. */
  check(index: number | undefined, value: Json, at = "$"): string[] {
    if (index === undefined) return [];
    const node = this.get(index);
    if (value === null) return node.nullable || isAny(node) || node.enum?.includes(null) ? [] : [`${at}: null`];
    if (node.open) {
      const choices = (node.oneOf ?? node.anyOf)!.map((child) => this.check(child, value, at));
      if (!choices.some((c) => c.length === 0)) return [`${at}: matches no variant (${choices[0]![0]})`];
    }
    if (node.enum && !node.enum.includes(value)) return [`${at}: ${JSON.stringify(value)} not in enum`];
    const type = node.type ?? (node.properties ? "object" : node.items !== undefined ? "array" : undefined);
    switch (type) {
      case "array":
        if (!Array.isArray(value)) return [`${at}: expected array`];
        return value.flatMap((v, i) => this.check(node.items, v, `${at}[${i}]`));
      case "object": {
        if (!isObject(value)) return [`${at}: expected object`];
        const missing = (node.required ?? []).filter((k) => value[k] === undefined && (!node.properties || k in node.properties)).map((k) => `${at}.${k}: missing`);
        return missing.concat(
          Object.entries(node.properties ?? {}).flatMap(([k, child]) =>
            value[k] === undefined ? [] : this.check(child, value[k], `${at}.${k}`),
          ),
        );
      }
      case "string":
        if (typeof value !== "string") return [`${at}: expected string, got ${typeof value}`];
        if (node.format === "date-time" && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:?\d\d)$/.test(value)) return [`${at}: bad date-time ${value}`];
        return [];
      case "integer":
        return Number.isInteger(value) ? [] : [`${at}: expected integer`];
      case "number":
        return typeof value === "number" ? [] : [`${at}: expected number`];
      case "boolean":
        return typeof value === "boolean" ? [] : [`${at}: expected boolean`];
      default:
        return [];
    }
  }
}

/** Bridges small type differences between API versions, such as epoch milliseconds against ISO dates. */
function coerce(node: SchemaNode, value: Json): Json {
  if (node.type === "string" && (typeof value === "number" || typeof value === "boolean")) {
    return node.format === "date-time" ? new Date(Number(value)).toISOString() : String(value);
  }
  if (node.type === "string" && node.format === "date-time" && /^\d{4}-\d\d-\d\d$/.test(value)) return `${value}T00:00:00.000Z`;
  if ((node.type === "integer" || node.type === "number") && typeof value === "string") {
    const n = Number(value);
    return Number.isNaN(n) ? Date.parse(value) || 0 : n;
  }
  if (node.type === "boolean" && typeof value === "string") return value === "true";
  return value;
}
