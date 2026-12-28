import type { Operation } from "./catalog.ts";
import { Context, Reply } from "./context.ts";
import { badRequest, notFound } from "./errors.ts";
import { applyPatch } from "./patch.ts";
import type { Router } from "./router.ts";
import type { Schemas } from "./schema.ts";
import { type Obj, hexId, now, uuid } from "./store.ts";

export type Fidelity = "stateful" | "sample";

/**
 * Serves every operation that has no handler of its own, from its OpenAPI definition alone.
 *
 * Operations that look like CRUD on a collection or on a settings object keep state. The rest
 * (reports, AI insights, actions) answer with a sample built from the spec.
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

  handle(ctx: Context, route: string): { body: unknown; fidelity: Fidelity } {
    const stateful = (body: unknown) => ({ body, fidelity: "stateful" as const });
    const { op, path } = ctx;
    const parentRoute = route.slice(0, route.lastIndexOf("/"));
    const parentPath = path.slice(0, path.lastIndexOf("/"));
    this.#requireParents(ctx, route);

    if (route.endsWith("/{}") && this.isCollection(parentRoute)) {
      const items = ctx.collection(parentPath);
      const id = ctx.params.at(-1)!;
      const item = items.get(id);
      switch (op.method) {
        case "GET":
          if (item) return stateful(item);
          break;
        case "DELETE":
          if (item) {
            items.delete(item);
            ctx.store.dropUnder(`${path}/`);
            return stateful(op.response?.schema === undefined ? undefined : item);
          }
          break;
        case "PATCH":
          if (item) return stateful(items.update(item, this.#replace(item, applyPatch(item, ctx.body))));
          break;
        case "PUT":
          if (item) return stateful(items.update(item, this.#replace(item, { ...object(ctx.body), ...identityOf(item) })));
          break;
      }
      if (op.method !== "POST") throw notFound(parentRoute.split("/").at(-1)!, id);
    }

    if (this.isCollection(route)) {
      if (op.method === "GET" && this.#schemas.isArray(op.response?.schema)) return stateful(ctx.page(ctx.collection(path).all()));
      if (op.method === "POST" && this.#createsItem(op)) return stateful(this.create(ctx, path));
    }

    const bulkDelete = /\/(bulk-delete|delete)$/.test(route) && op.method === "POST" && this.isCollection(parentRoute);
    if (bulkDelete) {
      const ids = Array.isArray(ctx.body) ? ctx.body : (Object.values(ctx.body ?? {}).find(Array.isArray) ?? []);
      const items = ctx.collection(parentPath);
      for (const id of ids) {
        const item = items.get(typeof id === "string" ? id : id?.id);
        if (item) items.delete(item);
      }
      return stateful(this.#sample(op));
    }

    // A settings object: GET plus PUT or PATCH on the same path.
    if (!route.endsWith("/{}") || !this.isCollection(parentRoute)) {
      const settings = this.#has("GET", route);
      if (settings && (this.#has("PUT", route) ?? this.#has("PATCH", route))) {
        const current = () => ctx.store.value(path) ?? this.#sample(settings);
        switch (op.method) {
          case "GET":
            return stateful(current());
          case "PUT":
          case "POST":
            // File uploads have no JSON to keep, so they are only acknowledged.
            if (Object.keys(ctx.files).length || typeof ctx.body !== "object" || Buffer.isBuffer(ctx.body)) break;
            return stateful(ctx.store.setValue(path, ctx.body));
          case "PATCH":
            return stateful(ctx.store.setValue(path, applyPatch(current(), ctx.body)));
          case "DELETE":
            ctx.store.setValue(path, undefined);
            return stateful(undefined);
        }
      }
    }

    return { body: this.#sample(op), fidelity: "sample" };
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
    if (has("created")) item.created = now();
    if (has("modified")) item.modified = item.created ?? now();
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
