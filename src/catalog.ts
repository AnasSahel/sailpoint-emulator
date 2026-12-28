import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

/** A trimmed OpenAPI schema. Child schemas are indexes into `Catalog.schemas`. */
export interface SchemaNode {
  type?: string;
  format?: string;
  nullable?: boolean;
  /** Set by the server, so not required in a request. */
  readOnly?: boolean;
  enum?: unknown[];
  default?: unknown;
  example?: unknown;
  required?: string[];
  properties?: Record<string, number>;
  items?: number;
  allOf?: number[];
  oneOf?: number[];
  anyOf?: number[];
  additionalProperties?: boolean | number;
}

export interface Body {
  type: string;
  schema?: number;
  example?: unknown;
}

export interface Operation {
  /** `root` holds the per-API versioned paths (`/roles/v1`); the rest are URL prefixes (`/v3`). */
  version: string;
  method: string;
  path: string;
  id: string;
  tag: string;
  status: number;
  response?: Body;
  request?: Body;
  limit?: { default: number; max: number };
  experimental?: boolean;
  scopes?: string[];
}

export interface Catalog {
  source: string;
  schemas: SchemaNode[];
  operations: Operation[];
}

let cached: Catalog | undefined;

export function loadCatalog(): Catalog {
  cached ??= JSON.parse(gunzipSync(readFileSync(new URL("../spec/catalog.json.gz", import.meta.url))).toString("utf8"));
  return cached!;
}
