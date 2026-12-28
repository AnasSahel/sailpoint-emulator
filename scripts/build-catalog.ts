/**
 * Builds spec/catalog.json.gz from SailPoint's public OpenAPI specs
 * (https://github.com/sailpoint-oss/api-specs, MIT).
 *
 *   node scripts/build-catalog.ts [path-to-api-specs-checkout]
 *
 * Without a path, it downloads the current main branch. The catalog keeps what the emulator needs
 * at runtime (routes, parameters, schemas, examples) and drops the prose. Identical schemas are
 * stored once and referenced by index, which takes 45 MB of specs down to about 1 MB.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Catalog, Operation, SchemaNode } from "../src/catalog.ts";

const VERSIONS = { root: "", v3: ".v3", beta: ".beta", v2024: ".v2024", v2025: ".v2025", v2026: ".v2026" };
const METHODS = ["get", "post", "put", "patch", "delete"];
const REPO = "https://github.com/sailpoint-oss/api-specs";

function checkout(): { dir: string; commit: string } {
  const given = process.argv[2];
  if (given) return { dir: given, commit: process.argv[3] ?? "unknown" };
  const commit = execFileSync("git", ["ls-remote", REPO, "refs/heads/main"], { encoding: "utf8" }).split(/\s/)[0]!;
  const dir = mkdtempSync(join(tmpdir(), "api-specs-"));
  execFileSync("git", ["clone", "--quiet", "--depth", "1", REPO, dir]);
  return { dir, commit };
}

const { dir, commit } = checkout();
const schemas: SchemaNode[] = [];
const seen = new Map<string, number>();

/** Stores a node once and returns its index. */
function intern(node: SchemaNode): number {
  const key = JSON.stringify(node);
  let index = seen.get(key);
  if (index === undefined) {
    index = schemas.push(node) - 1;
    seen.set(key, index);
  }
  return index;
}

function resolve(doc: any, node: any): any {
  let current = node;
  while (current?.$ref) {
    current = current.$ref
      .slice(2)
      .split("/")
      .reduce((at: any, part: string) => at[part.replace(/~1/g, "/").replace(/~0/g, "~")], doc);
  }
  return current;
}

function schemaIndex(doc: any, raw: any, depth = 0): number {
  const s = resolve(doc, raw);
  // Recursive schemas (for example nested SOD criteria) are cut off here and accept anything below.
  if (!s || typeof s !== "object" || depth > 14) return intern({});
  const out: SchemaNode = {};
  const type = Array.isArray(s.type) ? s.type.find((t: string) => t !== "null") : s.type;
  if (type) out.type = type;
  if (s.nullable || (Array.isArray(s.type) && s.type.includes("null"))) out.nullable = true;
  if (s.readOnly) out.readOnly = true;
  if (s.format) out.format = s.format;
  if (s.enum) out.enum = s.enum;
  if (s.default !== undefined) out.default = s.default;
  if (s.example !== undefined) out.example = s.example;
  if (Array.isArray(s.required) && s.required.length) out.required = s.required;
  if (s.properties) {
    out.properties = Object.fromEntries(
      Object.entries(s.properties).map(([name, child]) => [name, schemaIndex(doc, child, depth + 1)]),
    );
  }
  if (s.items) out.items = schemaIndex(doc, s.items, depth + 1);
  for (const key of ["allOf", "oneOf", "anyOf"] as const) {
    if (s[key]) out[key] = s[key].map((child: any) => schemaIndex(doc, child, depth + 1));
  }
  if (s.additionalProperties !== undefined) {
    out.additionalProperties =
      typeof s.additionalProperties === "object" && Object.keys(s.additionalProperties).length
        ? schemaIndex(doc, s.additionalProperties, depth + 1)
        : s.additionalProperties !== false;
  }
  return intern(out);
}

function body(doc: any, content: any): { type: string; schema?: number; example?: unknown } | undefined {
  const types = Object.keys(content ?? {});
  if (!types.length) return undefined;
  const type = types.find((t) => t.includes("json")) ?? types[0]!;
  const media = content[type];
  const example = media.example ?? (Object.values(media.examples ?? {})[0] as any)?.value;
  return {
    type,
    ...(media.schema && { schema: schemaIndex(doc, media.schema) }),
    ...(example !== undefined && { example }),
  };
}

const operations: Operation[] = [];
for (const [version, suffix] of Object.entries(VERSIONS)) {
  const doc = JSON.parse(readFileSync(join(dir, `dereferenced/deref-sailpoint-api${suffix}.json`), "utf8"));
  for (const [path, item] of Object.entries<any>(doc.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const parameters = [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p) => resolve(doc, p));
      const statuses = Object.keys(op.responses).filter((s) => s.startsWith("2"));
      const status = Number(statuses[0] ?? 200);
      const response = body(doc, resolve(doc, op.responses[String(status)])?.content);
      const request = body(doc, resolve(doc, op.requestBody)?.content);
      const limit = parameters.find((p) => p.name === "limit")?.schema;
      const scopes = (op.security ?? []).flatMap((s: any) => Object.values(s).flat());
      operations.push({
        version,
        method: method.toUpperCase(),
        path,
        id: op.operationId ?? `${method}${path.replace(/\W+/g, "_")}`,
        tag: op.tags?.[0] ?? "",
        status,
        ...(response && { response }),
        ...(request && { request }),
        ...(limit && { limit: { default: limit.default ?? 250, max: limit.maximum ?? 250 } }),
        ...(parameters.some((p) => p.name === "X-SailPoint-Experimental" && p.required) && { experimental: true }),
        ...(scopes.length && { scopes }),
      });
    }
  }
}

const catalog: Catalog = { source: `${REPO}/tree/${commit}`, schemas, operations };
const target = new URL("../spec/catalog.json.gz", import.meta.url);
const zipped = gzipSync(JSON.stringify(catalog), { level: 9 });
writeFileSync(target, zipped);
if (existsSync(join(dir, "LICENSE"))) writeFileSync(new URL("../spec/LICENSE", import.meta.url), readFileSync(join(dir, "LICENSE")));
console.log(`${operations.length} operations, ${schemas.length} schemas, ${(zipped.length / 1024).toFixed(0)} KB`);
