import type { Operation } from "./catalog.ts";
import type { Emulator } from "./emulator.ts";
import { badRequest, notFound } from "./errors.ts";
import { type Lookup, parseFilter, sortBy } from "./filter.ts";
import type { Json } from "./schema.ts";
import type { Collection, Obj, Store } from "./store.ts";

export interface Upload {
  filename: string;
  content: Buffer;
}

/** A response whose status, headers or raw body differ from the operation's default. */
export class Reply {
  readonly status: number | undefined;
  readonly body: Json;
  readonly headers: Record<string, string>;
  constructor(body: Json, options: { status?: number; headers?: Record<string, string> } = {}) {
    this.body = body;
    this.status = options.status;
    this.headers = options.headers ?? {};
  }
}

export interface Caller {
  /** Undefined for API clients that are not tied to a person. */
  identityId: string | undefined;
  clientId: string;
  scopes: string[];
}

export interface PageOptions {
  /** Maps API filter names to stored fields, for example `{ email: "emailAddress" }`. */
  fields?: Record<string, string>;
  filters?: string | undefined;
}

export interface ContextInit {
  emulator: Emulator;
  op: Operation;
  params: string[];
  path: string;
  query: URLSearchParams;
  body: Json;
  files: Record<string, Upload>;
  caller: Caller;
}

/** Everything a handler needs to answer one request. */
export class Context implements ContextInit {
  readonly emulator: Emulator;
  readonly op: Operation;
  readonly params: string[];
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: Json;
  readonly files: Record<string, Upload>;
  readonly caller: Caller;
  readonly headers: Record<string, string> = {};

  constructor(init: ContextInit) {
    this.emulator = init.emulator;
    this.op = init.op;
    this.params = init.params;
    this.path = init.path;
    this.query = init.query;
    this.body = init.body;
    this.files = init.files;
    this.caller = init.caller;
  }

  get store(): Store {
    return this.emulator.store;
  }

  /** The tenant's time. Never use `Date.now()` for what a client sees. */
  now(): string {
    return this.store.now();
  }

  collection(path: string): Collection {
    return this.store.collection(path);
  }

  /** The item that path parameter `index` names, or a 404. */
  item(path: string, index = 0): Obj {
    return this.require(path, this.params[index]!);
  }

  require(path: string, id: string): Obj {
    const found = this.collection(path).get(id);
    if (!found) throw notFound(path.split("/").findLast((s) => /^[a-z-]+$/.test(s)) ?? path, id);
    return found;
  }

  /** The calling identity's ID. `me` in a query resolves to it. */
  get me(): string {
    return this.caller.identityId ?? this.emulator.adminId;
  }

  who(param: string): string | undefined {
    const value = this.query.get(param);
    return value === "me" ? this.me : (value ?? undefined);
  }

  /** Applies filters, sorters, offset, limit and count, the way every SailPoint list endpoint does. */
  page(items: Obj[], options: PageOptions = {}): Obj[] {
    const fields = options.fields ?? {};
    const get: Lookup = (item, path) => this.emulator.lookup(item, fields[path] ?? path);
    const filters = options.filters ?? this.query.get("filters");
    let out = filters ? items.filter(parseFilter(filters, get)) : items;
    const sorters = this.query.get("sorters");
    if (sorters) out = sortBy(out, sorters.split(","), get);
    return this.slice(out);
  }

  slice<T>(items: T[]): T[] {
    const max = this.op.limit?.max ?? 250;
    const limit = this.#integer("limit", this.op.limit?.default ?? 250);
    const offset = this.#integer("offset", 0);
    if (limit > max) throw badRequest(`limit must be between 0 and ${max}, got ${limit}.`);
    if (this.query.get("count") === "true") this.headers["X-Total-Count"] = String(items.length);
    return items.slice(offset, offset + limit);
  }

  #integer(name: string, fallback: number): number {
    const raw = this.query.get(name);
    if (raw === null || raw === "") return fallback;
    if (!/^\d+$/.test(raw)) throw badRequest(`${name} must be a non-negative integer, got "${raw}".`);
    return Number(raw);
  }
}

export type Handler = (ctx: Context) => Json;
/** Handlers by `METHOD /route`, with the version removed: `GET /roles/{}`. They serve all API versions. */
export type Handlers = Record<string, Handler>;
