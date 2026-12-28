import type { Operation } from "./catalog.ts";

interface Node {
  fixed: Map<string, Node>;
  param?: Node;
  ops: Map<string, Operation>;
}

export interface Match {
  op: Operation;
  params: string[];
  /** The path with the API version removed and parameters blanked: `/roles/{}`. Shared by all versions. */
  route: string;
  /** The same, with the actual values: `/roles/2c91...`. Used as the storage key. */
  path: string;
}

const PREFIXES = new Set(["v3", "beta", "v2024", "v2025", "v2026"]);
const isParam = (segment: string) => segment.startsWith("{");
const node = (): Node => ({ fixed: new Map(), ops: new Map() });

/** Holds the root paths a second time, without their version. */
const ANY = "any";

/** Removes the first `v1`-like segment. */
function dropVersion(segments: string[]): string[] {
  const at = segments.findIndex((s) => /^v\d+$/.test(s));
  return at < 0 ? segments : segments.toSpliced(at, 1);
}

const blank = (segments: string[]) => `/${segments.map((s) => (isParam(s) ? "{}" : s)).join("/")}`;

/** `/roles/{id}` becomes `/roles/{}`. */
export const blankPath = (path: string) => blank(path.split("/").slice(1));

/** Removes the version from a path that someone wrote: `/v3/roles` and `/roles/v1` become `/roles`. */
export function unversioned(path: string): string {
  const segments = path.split("/").slice(1);
  return `/${(PREFIXES.has(segments[0]!) ? segments.slice(1) : dropVersion(segments)).join("/")}`;
}

/** `/roles/v1/{id}` and `/v3/roles/{id}` are the same resource. This gives both the name `/roles/{}`. */
export function routeOf(op: Pick<Operation, "version" | "path">): string {
  const parts = op.path.split("/").slice(1);
  return blank(op.version === "root" ? dropVersion(parts) : parts);
}

export class Router {
  readonly #roots = new Map<string, Node>();
  /** Every `METHOD /route` that exists in some version. */
  readonly routes = new Map<string, Operation>();

  constructor(operations: Operation[]) {
    for (const op of operations) this.add(op);
  }

  add(op: Operation): void {
    this.#insert(op.version, op.path, op);
    if (op.version === "root") this.#insert(ANY, dropVersion(op.path.split("/")).join("/"), op);
    const key = `${op.method} ${routeOf(op)}`;
    if (!this.routes.has(key)) this.routes.set(key, op);
  }

  #insert(version: string, path: string, op: Operation): void {
    let at = this.#roots.get(version);
    if (!at) this.#roots.set(version, (at = node()));
    for (const segment of path.split("/").slice(1)) {
      if (isParam(segment)) at = at.param ??= node();
      else {
        let next = at.fixed.get(segment);
        if (!next) at.fixed.set(segment, (next = node()));
        at = next;
      }
    }
    at.ops.set(op.method, op);
  }

  /** Returns the match, or the methods that the path does support. */
  match(method: string, pathname: string): Match | { allowed: string[] } {
    const segments = pathname.split("/").slice(1).map(decodeSegment);
    if (segments.at(-1) === "") segments.pop();
    const version = PREFIXES.has(segments[0] ?? "") ? segments.shift()! : "root";
    const allowed = new Set<string>();

    const walk = (at: Node | undefined, i: number, params: string[]): { op: Operation; params: string[] } | undefined => {
      if (!at) return undefined;
      if (i === segments.length) {
        const op = at.ops.get(method);
        if (op) return { op, params };
        for (const m of at.ops.keys()) allowed.add(m);
        return undefined;
      }
      const segment = segments[i]!;
      return walk(at.fixed.get(segment), i + 1, params) ?? walk(at.param, i + 1, [...params, segment]);
    };

    let found = walk(this.#roots.get(version), 0, []);
    if (!found && !allowed.size && version === "root" && segments.some((s) => /^v\d+$/.test(s))) {
      // SailPoint moved the version within some paths (`/ssf/v1/jwks`, `/ssf/jwks`). Older SDKs use the old place.
      segments.splice(0, segments.length, ...dropVersion(segments));
      found = walk(this.#roots.get(ANY), 0, []);
    }
    if (!found) return { allowed: [...allowed] };
    const route = routeOf(found.op);
    let next = 0;
    const path = route.replace(/\{\}/g, () => encodeURIComponent(found.params[next++]!));
    return { ...found, route, path };
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
