import { randomUUID } from "node:crypto";
import { Auth, scopeAllows } from "./auth.ts";
import { type Operation, loadCatalog } from "./catalog.ts";
import { Context, type Handler, Reply, type Upload } from "./context.ts";
import { ApiError, badRequest, forbidden } from "./errors.ts";
import { lookup } from "./filter.ts";
import { type Fidelity, GenericEngine } from "./generic.ts";
import { extraOperations, fixedAnswers, handlers } from "./handlers/index.ts";
import { DEFAULT_COMPANY, type Pack, PackError, loadPack } from "./pack.ts";
import { Router } from "./router.ts";
import { type Json, Schemas } from "./schema.ts";
import { seed } from "./seed.ts";
import { type Obj, Store, stableId, stableUuid } from "./store.ts";

export interface Config {
  /** Which company to load: the name of one in packs/, or the path of a folder. */
  company: string;
  /** Tenant name. The company sets it when it is left out. */
  org: string;
  pod: string;
  /** JSON file that keeps state between runs. In memory only when unset. */
  dataFile?: string | undefined;
  /** Start without the company's people and access, only the admin identity. */
  empty: boolean;
  /** Requests allowed per token in 10 seconds. SailPoint allows 100. 0 turns it off. */
  rateLimit: number;
  /** Reject experimental endpoints when the X-SailPoint-Experimental header is missing. */
  enforceExperimental: boolean;
}

export const defaults: Omit<Config, "org"> = { company: DEFAULT_COMPANY, pod: "emulator", empty: false, rateLimit: 0, enforceExperimental: false };

export interface ApiRequest {
  method: string;
  pathname: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  body?: Json;
  files?: Record<string, Upload>;
}

export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  /** JSON value, or a Buffer for files. */
  body?: Json;
  operation?: Operation;
}

/** The emulated tenant. It has no HTTP in it, so tests and other servers can call `handle` directly. */
export class Emulator {
  readonly config: Config;
  /** The company as its files were at the start. Undefined for an empty tenant. */
  readonly pack: Pack | undefined;
  readonly store: Store;
  readonly schemas: Schemas;
  readonly router: Router;
  readonly auth: Auth;
  readonly adminId = stableId("identity:slpt.admin");
  readonly tenantId: string;
  readonly generic: GenericEngine;
  readonly #hits = new Map<string, number[]>();

  constructor(config: Partial<Config> = {}) {
    const pack = loadPack(config.company ?? defaults.company);
    this.config = { ...defaults, ...config, org: config.org ?? pack.org };
    this.pack = this.config.empty ? undefined : pack;
    this.tenantId = stableUuid(`tenant:${this.config.org}`);
    const catalog = loadCatalog();
    this.schemas = new Schemas(catalog.schemas);
    this.router = new Router([...catalog.operations, ...extraOperations]);
    this.generic = new GenericEngine(this.schemas, this.router);
    this.auth = new Auth(this);
    // In memory first, so that a company with a mistake in it never touches the data file.
    this.store = new Store();
    this.reset();
    const fresh = this.store.snapshot();
    this.store = new Store(this.config.dataFile);
    if (!this.store.load()) this.store.restore(fresh);
    const saved = this.store.value("/_company")?.name;
    if (this.pack && saved && saved !== this.pack.name) throw new PackError(`${this.config.dataFile} holds the company "${saved}", not "${this.pack.name}". Choose that company, or another data file.`);
  }

  /** Back to the chosen company. */
  reset(): void {
    this.store.clear();
    seed(this, this.pack);
  }

  lookup(item: Obj, path: string): Json {
    return lookup(item, path);
  }

  handle(request: ApiRequest): ApiResponse {
    const requestId = randomUUID().replaceAll("-", "");
    const headers: Record<string, string> = { "SLPT-Request-ID": requestId };
    try {
      return this.#dispatch(request, headers);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return { status: error.status, headers: { ...headers, ...(error.status === 429 && { "Retry-After": "10" }), ...(error.status === 501 && { "X-Emulator-Fidelity": "unsupported" }) }, body: error.body };
    }
  }

  #dispatch(request: ApiRequest, headers: Record<string, string>): ApiResponse {
    const caller = this.auth.authenticate(request.headers.authorization);
    this.#countHit(caller.clientId);

    const match = this.router.match(request.method, request.pathname);
    if ("allowed" in match) {
      if (match.allowed.length) throw new ApiError(405, "405 Method not allowed", `${request.method} is not supported here. Supported: ${match.allowed.join(", ")}.`);
      throw new ApiError(404, "404 Not found", `No such endpoint: ${request.method} ${request.pathname}`);
    }
    const { op, params, route, path } = match;
    if (!scopeAllows(caller.scopes, op.scopes)) throw forbidden(`The token needs one of these scopes: ${op.scopes!.join(", ")}.`);
    if (this.config.enforceExperimental && op.experimental && request.headers["x-sailpoint-experimental"] !== "true") {
      throw badRequest("This is an experimental API. Set the header X-SailPoint-Experimental: true to use it.");
    }
    const handler: Handler | undefined = handlers[`${op.method} ${route}`];
    // What is wrong with the body does not matter when no body would work.
    if (handler !== undefined || this.generic.kind(op, route) !== "unsupported") this.#checkBody(op, request.body);

    const ctx = new Context({ emulator: this, op, params, path, query: request.query, body: request.body, files: request.files ?? {}, caller });
    let fidelity: Fidelity = "stateful";
    let body: Json;
    if (handler) {
      body = handler(ctx);
      if (fixedAnswers.has(`${op.method} ${route}`)) fidelity = "sample";
    }
    else ({ body, fidelity } = this.generic.handle(ctx, route));

    let status = op.status;
    if (body instanceof Reply) {
      status = body.status ?? status;
      Object.assign(headers, body.headers);
      body = body.body;
    }
    if (status === 200 && body === undefined && !op.response) status = 204;
    // "sample" tells the caller that the answer is fixed.
    Object.assign(headers, ctx.headers, { "X-Emulator-Fidelity": fidelity });
    if (body !== undefined && !Buffer.isBuffer(body)) body = this.schemas.shape(op.response?.schema, body);
    return { status, headers, body, operation: op };
  }

  /** Rejects bodies that lack a required field, as the tenant does. */
  #checkBody(op: Operation, body: Json): void {
    if (op.request?.schema === undefined || !op.request.type.startsWith("application/json")) return;
    const node = this.schemas.get(op.request.schema);
    if (!node.required?.length || body === null || typeof body !== "object" || Array.isArray(body)) return;
    // The specs reuse response schemas for requests, so "required" can include what the server fills in.
    const optional = (field: string) => {
      if (["id", "created", "modified"].includes(field)) return true;
      const child = node.properties?.[field];
      if (child === undefined) return false;
      const schema = this.schemas.get(child);
      return schema.default !== undefined || Boolean(schema.readOnly);
    };
    const missing = node.required.filter((field) => body[field] === undefined && !optional(field));
    if (missing.length) throw badRequest(`Required data missing or empty: ${missing.join(", ")}.`);
  }

  #countHit(clientId: string): void {
    if (!this.config.rateLimit) return;
    const since = Date.now() - 10_000;
    const recent = (this.#hits.get(clientId) ?? []).filter((t) => t > since);
    if (recent.length >= this.config.rateLimit) throw new ApiError(429, "", "Rate limit exceeded", { message: " Rate Limit Exceeded " });
    recent.push(Date.now());
    this.#hits.set(clientId, recent);
  }
}
