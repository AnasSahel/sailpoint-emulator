import type { Operation } from "./catalog.ts";
import { Context, Reply } from "./context.ts";
import { badRequest, notFound, unsupported } from "./errors.ts";
import { applyPatch } from "./patch.ts";
import type { Router } from "./router.ts";
import type { Schemas } from "./schema.ts";
import { type Obj, hexId, uuid } from "./store.ts";

/** `custom` answers come from a handler outside the emulator. */
export type Fidelity = "stateful" | "sample" | "custom";

/**
 * Serves every operation that has no handler of its own, from its OpenAPI definition alone.
 *
 * Operations that look like CRUD on a collection or on a settings object keep state. Of the rest,
 * reads (reports, AI insights) answer with a sample built from the spec, and writes fail with a 501.
 */
export class GenericEngine {
  readonly #schemas: Schemas;
  readonly #router: Router;

  constructor(schemas: Schemas, router: Router) {
    this.#schemas = schemas;
    this.#router = router;
  }

  #has(method: string, route: string): Operation | undefined {
    return this.#router.routes.get(`${method} ${route}`);
  }

  isCollection(route: string): boolean {
    const list = this.#has("GET", route);
    if (list) return this.#schemas.isArray(list.response?.schema);
    return Boolean(this.#has("POST", route) && (this.#has("GET", `${route}/{}`) ?? this.#has("DELETE", `${route}/{}`)));
  }

  /** Decides from the spec alone how an operation is served. `sample` and `unsupported` keep no state, the others do. */
  kind(op: Operation, route: string): "item" | "list" | "create" | "bulk-delete" | "settings" | "sample" | "unsupported" {
    const parentRoute = route.slice(0, route.lastIndexOf("/"));
    const isItem = route.endsWith("/{}") && this.isCollection(parentRoute);
    if (isItem && op.method !== "POST") return "item";
    if (this.isCollection(route)) {
      if (op.method === "GET" && this.#schemas.isArray(op.response?.schema)) return "list";
      if (op.method === "POST" && this.#createsItem(op)) return "create";
    }
    if (op.method === "POST" && /\/(bulk-delete|delete)$/.test(route) && this.isCollection(parentRoute)) return "bulk-delete";
    // A settings object: GET plus PUT or PATCH on the same path. File uploads have no JSON to keep.
    const upload = op.request !== undefined && !op.request.type.includes("json");
    if (!isItem && !upload && this.#has("GET", route) && (this.#has("PUT", route) ?? this.#has("PATCH", route))) return "settings";
    return op.method === "GET" ? "sample" : "unsupported";
  }

  handle(ctx: Context, route: string): { body: unknown; fidelity: Fidelity } {
    this.#requireParents(ctx, route);
    const kind = this.kind(ctx.op, route);
    return { body: this.#serve(kind, ctx, route), fidelity: kind === "sample" ? "sample" : "stateful" };
  }

  #serve(kind: ReturnType<GenericEngine["kind"]>, ctx: Context, route: string): unknown {
    const { op, path } = ctx;
    const parentPath = path.slice(0, path.lastIndexOf("/"));
    switch (kind) {
      case "item": {
        const items = ctx.collection(parentPath);
        const id = ctx.params.at(-1)!;
        const item = items.get(id);
        if (!item) throw notFound(route.split("/").at(-2)!, id);
        if (op.method === "PATCH") return items.update(item, this.#replace(item, applyPatch(item, ctx.body)));
        if (op.method === "PUT") return items.update(item, this.#replace(item, { ...object(ctx.body), ...identityOf(item) }));
        if (op.method === "GET") return item;
        items.delete(item);
        ctx.store.dropUnder(`${path}/`);
        return op.response?.schema === undefined ? undefined : item;
      }
      case "list":
        return ctx.page(ctx.collection(path).all());
      case "create":
        return this.create(ctx, path);
      case "bulk-delete": {
        const ids = Array.isArray(ctx.body) ? ctx.body : (Object.values(ctx.body ?? {}).find(Array.isArray) ?? []);
        const items = ctx.collection(parentPath);
        for (const id of ids) {
          const item = items.get(typeof id === "string" ? id : id?.id);
          if (item) items.delete(item);
        }
        return this.#sample(op);
      }
      case "settings": {
        const current = () => ctx.store.value(path) ?? this.#sample(this.#has("GET", route)!);
        if (op.method === "GET") return current();
        if (op.method === "PATCH") return ctx.store.setValue(path, applyPatch(current(), ctx.body));
        if (op.method === "DELETE") {
          ctx.store.setValue(path, undefined);
          return undefined;
        }
        return ctx.store.setValue(path, object(ctx.body));
      }
      case "sample":
        return this.#sample(op);
      case "unsupported":
        throw unsupported(`${op.method} ${op.version === "root" ? "" : `/${op.version}`}${op.path}`);
    }
  }

  /** Stores the request body as a new item, with the fields that SailPoint generates. */
  create(ctx: Context, path: string, extra: Obj = {}): Obj {
    const body = object(ctx.body);
    const schema = ctx.op.response?.schema;
    const node = schema === undefined ? undefined : this.#schemas.get(schema);
    const items = ctx.collection(path);
    const item: Obj = { ...body, ...extra };
    const has = (field: string) => node?.properties?.[field] !== undefined;
    if (has("id") || !node?.properties) {
      const example = node?.properties?.id === undefined ? "" : String(this.#schemas.get(node.properties.id).example ?? "");
      item.id = example.includes("-") ? uuid() : hexId();
    }
    if (has("created")) item.created = ctx.now();
    if (has("modified")) item.modified = item.created ?? ctx.now();
    if (typeof item.name === "string" && !has("id") && items.get(item.name)) throw badRequest(`"${item.name}" already exists.`);
    return items.put(schema === undefined ? item : { ...item, ...this.#schemas.shape(schema, item) });
  }

  /** `POST /things` creates only when the answer is one object. Some list-like POSTs are searches. */
  #createsItem(op: Operation): boolean {
    const answer = op.response?.schema;
    if (this.#schemas.isArray(answer) || this.#schemas.isArray(op.request?.schema)) return false;
    return answer === undefined || !["string", "integer", "number", "boolean"].includes(this.#schemas.get(answer).type ?? "");
  }

  /** A request below `/roles/<id>` is a 404 when that role does not exist. */
  #requireParents(ctx: Context, route: string): void {
    const routeParts = route.split("/");
    const pathParts = ctx.path.split("/");
    let param = 0;
    for (let i = 1; i < routeParts.length - 1; i++) {
      if (routeParts[i] !== "{}") continue;
      const id = ctx.params[param++]!;
      const parentRoute = routeParts.slice(0, i).join("/");
      const parentPath = pathParts.slice(0, i).join("/");
      if (this.isCollection(parentRoute) && ctx.store.has(parentPath)) ctx.require(parentPath, id);
    }
  }

  /** Empties `item` and returns the new content, so that removed fields do not survive. */
  #replace(item: Obj, next: Obj): Obj {
    for (const key of Object.keys(item)) if (!key.startsWith("_")) delete item[key];
    return next;
  }

  #sample(op: Operation): unknown {
    const response = op.response;
    if (!response) return undefined;
    if (!response.type.includes("json")) return new Reply(Buffer.from(typeof response.example === "string" ? response.example : ""), { headers: { "Content-Type": response.type } });
    if (response.example !== undefined && this.#schemas.check(response.schema, response.example).length === 0) return response.example;
    return this.#schemas.sample(response.schema);
  }
}

const object = (body: unknown): Obj => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw badRequest("The request body must be a JSON object.");
  return body as Obj;
};

const identityOf = (item: Obj): Obj =>
  Object.fromEntries(["id", "created"].filter((k) => item[k] !== undefined).map((k) => [k, item[k]]));
