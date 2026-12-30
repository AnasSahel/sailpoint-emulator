import { randomUUID } from "node:crypto";
import { Auth, scopeAllows } from "./auth.ts";
import { type Operation, loadCatalog } from "./catalog.ts";
import { Context, type Handler, Reply, type Upload } from "./context.ts";
import { type CustomHandler, type CustomHandlers, customHandlers, runCustom } from "./custom.ts";
import { ApiError, badRequest, forbidden } from "./errors.ts";
import { lookup } from "./filter.ts";
import { type Fidelity, GenericEngine } from "./generic.ts";
import { extraOperations, fixedAnswers, handlers, jobKinds } from "./handlers/index.ts";
import { Incidents } from "./incidents.ts";
import { Jobs } from "./jobs.ts";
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
  /** What goes wrong from the start: names of files in incidents/, or paths. */
  incidents: string[];
  /** How long an aggregation, an export or an import takes, in seconds on the tenant's clock. 0 is at once. */
  jobSeconds: number;
  /** Requests allowed per token in 10 seconds. SailPoint allows 100. 0 turns it off. */
  rateLimit: number;
  /** Reject experimental endpoints when the X-SailPoint-Experimental header is missing. */
  enforceExperimental: boolean;
  /** Your own handlers, by operation without the API version: `{ "POST /set-password": (ctx, next) => ... }`. */
  handlers: CustomHandlers;
}

export const defaults: Omit<Config, "org"> = { company: DEFAULT_COMPANY, pod: "emulator", empty: false, incidents: [], jobSeconds: 0, rateLimit: 0, enforceExperimental: false, handlers: {} };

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
  /** How long whoever serves this must wait before answering. */
  delayMs?: number;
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
  readonly incidents: Incidents;
  readonly jobs: Jobs;
  readonly adminId = stableId("identity:slpt.admin");
  readonly tenantId: string;
  readonly generic: GenericEngine;
  readonly #custom: Map<string, CustomHandler>;
  readonly #hits = new Map<string, number[]>();

  constructor(options: Partial<Config> = {}) {
    // An option that is there but undefined means its default.
    const config: Partial<Config> = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
    const pack = loadPack(config.company ?? defaults.company);
    this.config = { ...defaults, ...config, org: config.org ?? pack.org };
    this.pack = this.config.empty ? undefined : pack;
    this.tenantId = stableUuid(`tenant:${this.config.org}`);
    const catalog = loadCatalog();
    this.schemas = new Schemas(catalog.schemas, () => this.store.now());
    this.router = new Router([...catalog.operations, ...extraOperations]);
    this.#custom = customHandlers(this.config.handlers, this.router);
    this.generic = new GenericEngine(this.schemas, this.router);
    this.auth = new Auth(this);
    this.incidents = new Incidents(this, this.config.incidents);
    this.jobs = new Jobs(this, jobKinds);
    // In memory first, so that a company or an incident with a mistake in it never touches the data file.
    this.store = new Store();
    this.reset();
    const fresh = this.store.snapshot();
    this.store = new Store(this.config.dataFile);
    const loaded = this.store.load();
    if (!loaded) this.store.restore(fresh);
    const saved = this.store.value("/_company")?.name;
    if (this.pack && saved && saved !== this.pack.name) throw new PackError(`${this.config.dataFile} holds the company "${saved}", not "${this.pack.name}". Choose that company, or another data file.`);
    if (loaded) this.incidents.start();
  }

  /** Back to the company and the incidents chosen at start, and to real time. */
  reset(): void {
    this.store.clear();
    seed(this, this.pack);
    this.incidents.start();
  }

  /** Moves the tenant's time forward, then does what became due. */
  advance(seconds: number): void {
    if (!(Number.isSafeInteger(seconds) && seconds > 0)) throw badRequest("The clock moves by a whole number of seconds above 0. It only moves forward, and a reset returns to real time.");
    if (!this.store.clock.advance(seconds * 1000)) throw badRequest("The clock cannot go past the year 9998.");
    this.jobs.settle();
  }

  lookup(item: Obj, path: string): Json {
    return lookup(item, path);
  }

  handle(request: ApiRequest): ApiResponse {
    this.jobs.settle();
    const requestId = randomUUID().replaceAll("-", "");
    const headers: Record<string, string> = { "SLPT-Request-ID": requestId };
    const late: { delayMs?: number } = {};
    try {
      return { ...this.#dispatch(request, headers, late), ...late };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return { status: error.status, headers: { ...headers, ...(error.status === 429 && { "Retry-After": "10" }), ...(error.status === 501 && { "X-Emulator-Fidelity": "unsupported" }) }, body: error.body, ...late };
    }
  }

  /** `late` is filled in on the way, so that errors can be late too. */
  #dispatch(request: ApiRequest, headers: Record<string, string>, late: { delayMs?: number }): ApiResponse {
    const caller = this.auth.authenticate(request.headers.authorization);
    this.#countHit(caller.clientId);

    const match = this.router.match(request.method, request.pathname);
    if ("allowed" in match) {
      if (match.allowed.length) throw new ApiError(405, "405 Method not allowed", `${request.method} is not supported here. Supported: ${match.allowed.join(", ")}.`);
      throw new ApiError(404, "404 Not found", `No such endpoint: ${request.method} ${request.pathname}`);
    }
    const { op, params, route, path } = match;
    const incident = this.incidents.request(op.method, route);
    if (incident.ids.length) headers["X-Emulator-Incident"] = incident.ids.map(encodeURIComponent).join(",");
    if (incident.delayMs) late.delayMs = incident.delayMs;
    if (incident.failure) return { ...incident.failure, headers: { ...headers, ...incident.failure.headers }, operation: op };
    if (!scopeAllows(caller.scopes, op.scopes)) throw forbidden(`The token needs one of these scopes: ${op.scopes!.join(", ")}.`);
    if (this.config.enforceExperimental && op.experimental && request.headers["x-sailpoint-experimental"] !== "true") {
      throw badRequest("This is an experimental API. Set the header X-SailPoint-Experimental: true to use it.");
    }
    const key = `${op.method} ${route}`;
    const handler: Handler | undefined = handlers[key];
    const custom = this.#custom.get(key);
    // What is wrong with the body does not matter when no body would work.
    if (custom !== undefined || handler !== undefined || this.generic.kind(op, route) !== "unsupported") this.#checkBody(op, request.body);

    const ctx = new Context({ emulator: this, op, params, path, query: request.query, body: request.body, files: request.files ?? {}, caller });
    const builtIn = (): { body: Json; fidelity: Fidelity } =>
      handler ? { body: handler(ctx), fidelity: fixedAnswers.has(key) ? "sample" : "stateful" } : this.generic.handle(ctx, route);
    // Set before the handler runs, so that its errors say it too.
    if (custom) headers["X-Emulator-Fidelity"] = "custom";
    let { body, fidelity } = custom ? { body: runCustom(key, custom, ctx, () => builtIn().body), fidelity: "custom" as const } : builtIn();

    let status = op.status;
    if (body instanceof Reply) {
      status = body.status ?? status;
      Object.assign(headers, body.headers);
      body = body.body;
    }
    if (status === 200 && body === undefined && !op.response) status = 204;
    // "sample" tells the caller that the answer is fixed, and "custom" that it is not the emulator's own.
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
