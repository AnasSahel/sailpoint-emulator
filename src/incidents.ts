import { existsSync, readFileSync, readdirSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Emulator } from "./emulator.ts";
import { ApiError } from "./errors.ts";
import { PackError, type Shape, check, fields, isObject } from "./pack.ts";
import type { Json } from "./schema.ts";
import { type Obj } from "./store.ts";

/** Something that goes wrong in the tenant, read from one JSON file. incidents/README.md explains the format. */
export interface Incident {
  name: string;
  version: string;
  description?: string;
  effects: Effect[];
}

/** Answers matching API calls with an error, late, or both. */
interface RequestEffect {
  type: "request";
  method?: string;
  /** Without the API version, such as `/accounts/{id}`. */
  path?: string;
  status?: number;
  retryAfter?: number;
  delayMs?: number;
  /** Stop after this many calls. */
  times?: number;
}

/** The credentials of a direct source no longer work. */
interface ConnectionEffect {
  type: "connection";
  source?: string;
  message: string;
}

interface AggregationEffect {
  type: "aggregation";
  source?: string;
  outcome: "fail" | "stall" | "stop";
  atPercent?: number;
  /** How long a stall lasts. Without it, for ever. */
  seconds?: number;
  message?: string;
}

type Effect = RequestEffect | ConnectionEffect | AggregationEffect;

/** An incident that is on. `hits` counts the calls that each effect has changed. */
interface Active {
  id: string;
  incident: Incident;
  hits: number[];
}

/** Lives in the store, so that it is saved and restored with the rest of the tenant. */
interface State {
  /** In the order in which they were turned on. */
  active: Active[];
  /** What the sources that an incident broke were like before, by ID. */
  broken: Record<string, Obj>;
}

const FORMAT = 1;
const STATE = "/_incidents";
const BUNDLED = fileURLToPath(new URL("../incidents/", import.meta.url));
const MAX_DELAY = 10 * 60 * 1000;
/** A year, in seconds. */
const MAX_STALL = 365 * 86_400;

/** The incidents that come with the emulator. */
export const bundledIncidents = (): string[] => readdirSync(BUNDLED).filter((file) => file.endsWith(".json")).map((file) => basename(file, ".json")).sort();

const INCIDENT = fields({ format: "number", name: "text", version: "text", "description?": "text", effects: ["any"] });
const EFFECTS: Record<string, Shape> = {
  request: fields({
    type: "text", "method?": { oneOf: ["GET", "POST", "PUT", "PATCH", "DELETE"] }, "path?": "text", "status?": "number", "retryAfter?": "number", "delayMs?": "number", "times?": "number",
  }),
  connection: fields({ type: "text", "source?": "text", message: "text" }),
  aggregation: fields({ type: "text", "source?": "text", outcome: { oneOf: ["fail", "stall", "stop"] }, "atPercent?": "number", "seconds?": "number", "message?": "text" }),
};

/** Checks what can be known without a tenant. */
function parse(value: Json): Incident {
  // Before the rest, because another format may have other fields.
  if (isObject(value) && value.format !== FORMAT) throw new PackError(`format must be ${FORMAT}, the only one that this version of the emulator reads.`);
  check(value, INCIDENT, "incident:");
  if (!value.effects.length) throw new PackError("effects is empty, so nothing would go wrong.");
  value.effects.forEach((effect: Json, i: number) => {
    const at = `effects[${i}]`;
    const shape = isObject(effect) && Object.hasOwn(EFFECTS, effect.type) ? EFFECTS[effect.type] : undefined;
    if (!shape) throw new PackError(`${at}.type must be one of: ${Object.keys(EFFECTS).join(", ")}.`);
    check(effect, shape, at);
    const whole = (field: string, min: number, max: number) => {
      const n = effect[field];
      if (n !== undefined && !(Number.isInteger(n) && n >= min && n <= max)) throw new PackError(`${at}.${field} must be a whole number from ${min} to ${max}.`);
    };
    if (effect.type === "request") {
      const { status } = effect;
      if (status === undefined && effect.delayMs === undefined) throw new PackError(`${at} needs a status, a delayMs or both.`);
      if (status !== undefined && status !== 429 && !(Number.isInteger(status) && status >= 500 && status <= 599)) throw new PackError(`${at}.status must be 429 or from 500 to 599.`);
      if (status === 501) throw new PackError(`${at}.status cannot be 501. The emulator uses it for what it does not support.`);
      if (effect.retryAfter !== undefined && status !== 429) throw new PackError(`${at}.retryAfter goes with status 429 only.`);
      whole("retryAfter", 0, 86_400);
      whole("delayMs", 1, MAX_DELAY);
      whole("times", 1, 1_000_000);
    } else if (effect.type === "aggregation") {
      if ((effect.outcome === "fail") !== (effect.atPercent === undefined)) throw new PackError(`${at}: atPercent goes with "stall" and "stop", which need it, and not with "fail".`);
      whole("atPercent", 0, 99);
      if (effect.seconds !== undefined && effect.outcome !== "stall") throw new PackError(`${at}.seconds goes with "stall" only.`);
      whole("seconds", 1, MAX_STALL);
    }
  });
  return value;
}

/** Reads a bundled incident by name, or any file by path. */
function load(name: string): { id: string; incident: Incident } {
  const isPath = /[/\\]|\.json$/i.test(name);
  if (!isPath && !bundledIncidents().includes(name)) throw new PackError(`There is no incident "${name}". Available: ${bundledIncidents().join(", ")}. For a file of your own, give its path, such as ./${name}.json.`);
  const file = isPath ? resolve(name) : join(BUNDLED, `${name}.json`);
  if (!existsSync(file)) throw new PackError(`There is no file ${file}.`);
  try {
    return { id: basename(file).replace(/\.json$/i, ""), incident: parse(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))) };
  } catch (error) {
    throw new PackError(`The incident in ${file} cannot be used. ${(error as Error).message}`);
  }
}

/** What goes wrong in the tenant at the moment, and how each part of the emulator finds out. */
export class Incidents {
  readonly #emulator: Emulator;
  /** The ones chosen at start, as their files were then. */
  readonly #chosen: ReturnType<typeof load>[];

  constructor(emulator: Emulator, chosen: string[]) {
    this.#emulator = emulator;
    this.#chosen = chosen.map(load);
    const ids = this.#chosen.map(({ id }) => id);
    const twice = ids.find((id, i) => ids.indexOf(id) !== i);
    if (twice) throw new PackError(`The incident "${twice}" is chosen twice.`);
  }

  get #state(): State {
    return this.#emulator.store.value(STATE) ?? { active: [], broken: {} };
  }

  #save(state: State): void {
    this.#breakSources(state);
    this.#emulator.store.setValue(STATE, state.active.length ? state : undefined);
  }

  /** The incidents that are on, in the order in which they were turned on. */
  list(): Obj[] {
    return this.#state.active.map(({ id, incident, hits }) => ({ id, ...incident, hits }));
  }

  /** Names that `turnOn` knows. */
  available(): string[] {
    return [...new Set([...bundledIncidents(), ...this.#chosen.map(({ id }) => id)])].sort();
  }

  /** Turns on the incidents that were chosen at start. */
  start(): void {
    for (const { id, incident } of this.#chosen) this.#add(id, incident);
  }

  /** Turns on an incident by name. It never reads other files, because the name can come from a request. */
  turnOn(name: string): Obj {
    const chosen = this.#chosen.find(({ id }) => id === name);
    if (!chosen && !bundledIncidents().includes(name)) throw new PackError(`There is no incident "${name}". Available: ${this.available().join(", ")}.`);
    const { id, incident } = chosen ?? load(name);
    return this.#add(id, incident);
  }

  /** Turns on an incident that is not in a file. Its ID comes from its name: "Payroll is down" is `payroll-is-down`. */
  turnOnCustom(value: Json): Obj {
    const incident = structuredClone(parse(value));
    const id = incident.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
    if (!id) throw new PackError("incident: name needs a letter or a digit.");
    return this.#add(id, incident);
  }

  /** Returns false when it was not on. */
  turnOff(id: string): boolean {
    const { active, broken } = this.#state;
    const left = active.filter((a) => a.id !== id);
    this.#save({ active: left, broken });
    return left.length < active.length;
  }

  /** Turning on what is already on starts it again. */
  #add(id: string, incident: Incident): Obj {
    incident.effects.forEach((effect, i) => this.#checkNames(effect, `${id}, effects[${i}]`));
    const { active, broken } = this.#state;
    this.#save({ active: [...active.filter((a) => a.id !== id), { id, incident, hits: incident.effects.map(() => 0) }], broken });
    return this.list().at(-1)!;
  }

  /** Checks the names in an effect against the API and the tenant, where a mistake would go unnoticed. */
  #checkNames(effect: Effect, at: string): void {
    if (effect.type === "request") {
      const { path, method } = effect;
      if (path === undefined) return;
      const route = blank(path);
      const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((m) => this.#emulator.router.routes.has(`${m} ${route}`));
      if (!methods.length) throw new PackError(`${at}: the API has no path "${path}". Write it without the API version and with {id} for an ID, such as /accounts/{id}.`);
      if (method && !methods.includes(method)) throw new PackError(`${at}: ${path} has no ${method}. It has: ${methods.join(", ")}.`);
    } else if (effect.source !== undefined) {
      const sources = this.#emulator.store.collection("/sources").all();
      const source = sources.find((s) => s.name === effect.source);
      if (!source) throw new PackError(`${at}: there is no source "${effect.source}". Known: ${sources.map((s) => s.name).join(", ") || "none"}.`);
      if (effect.type === "connection" && !hasConnection(source)) throw new PackError(`${at}: "${effect.source}" is loaded from files, so it has no connection that can fail.`);
    }
  }

  /**
   * What happens to this API call. The incident turned on last decides, and within one the first effect
   * that is not used up. The error and the delay can come from different incidents.
   */
  request(method: string, route: string): { delayMs: number; failure?: { status: number; headers: Record<string, string>; body: Json }; ids: string[] } {
    const state = this.#state;
    const find = (field: "status" | "delayMs") => {
      for (const active of state.active.toReversed()) {
        const index = active.incident.effects.findIndex((e, i) =>
          e.type === "request" && e[field] !== undefined && (!e.method || e.method === method) && (!e.path || blank(e.path) === route) && (e.times === undefined || active.hits[i]! < e.times));
        if (index >= 0) return { active, index, effect: active.incident.effects[index] as RequestEffect };
      }
      return undefined;
    };
    const [error, delay] = [find("status"), find("delayMs")];
    if (!error && !delay) return { delayMs: 0, ids: [] };
    const used = error && delay && error.active === delay.active && error.index === delay.index ? [error] : [error, delay].filter((x) => x !== undefined);
    for (const { active, index } of used) active.hits[index]!++;
    this.#emulator.store.setValue(STATE, state);
    return { delayMs: delay?.effect.delayMs ?? 0, ...(error && { failure: failureOf(error.effect) }), ids: [...new Set(used.map((u) => u.active.id))] };
  }

  /** Why the source cannot be reached, or undefined when it can. */
  connectionError(source: Obj): string | undefined {
    return this.#connectionError(this.#state, source);
  }

  #connectionError(state: State, source: Obj): string | undefined {
    if (!hasConnection(source)) return undefined;
    return effectsOn(state, source).find((e) => e.type === "connection")?.message;
  }

  /** How an aggregation of this source goes wrong, or undefined when it does not. */
  aggregation(source: Obj): { outcome: "fail" | "stall" | "stop"; atPercent: number; stallMs?: number | undefined; message?: string | undefined } | undefined {
    const effect = effectsOn(this.#state, source).find((e) => e.type === "aggregation" || hasConnection(source));
    if (!effect) return undefined;
    if (effect.type === "connection") return { outcome: "fail", atPercent: 0, message: effect.message };
    return { outcome: effect.outcome, atPercent: effect.atPercent ?? 0, stallMs: effect.seconds === undefined ? undefined : effect.seconds * 1000, message: effect.message };
  }

  /** Call this when a source was added. */
  sourcesChanged(): void {
    const state = this.#state;
    if (state.active.length) this.#save(state);
  }

  /** Makes the sources that cannot be reached unhealthy, and the ones that can again what they were. */
  #breakSources(state: State): void {
    const sources = this.#emulator.store.collection("/sources");
    for (const source of sources.all()) {
      const before = state.broken[source.id];
      const isBroken = this.#connectionError(state, source) !== undefined;
      if (isBroken === Boolean(before)) continue;
      const connector = source.connectorAttributes;
      if (before) {
        const { connectorHealthy, ...health } = before;
        Object.assign(source, health, { since: this.#emulator.store.now() });
        if (connectorHealthy !== undefined && connector) connector.healthy = connectorHealthy;
        delete state.broken[source.id];
      } else {
        state.broken[source.id] = { healthy: source.healthy, status: source.status, connectorHealthy: connector?.healthy };
        // The specs do not say how SOURCE_STATE_ERROR_SOURCE and SOURCE_STATE_FAILURE_SOURCE differ, see docs/known-gaps.md.
        Object.assign(source, { healthy: false, status: "SOURCE_STATE_ERROR_SOURCE", since: this.#emulator.store.now() });
        if (connector?.healthy !== undefined) connector.healthy = false;
      }
    }
  }
}

/** A source that is loaded from files has no credentials. */
export const hasConnection = (source: Obj): boolean => source.connectionType !== "file";

/** The effects on this source, the one that decides first. */
const effectsOn = (state: State, source: Obj): (ConnectionEffect | AggregationEffect)[] =>
  state.active.toReversed().flatMap(({ incident }) => incident.effects).filter((e) => e.type !== "request").filter((e) => e.source === undefined || e.source === source.name);

/** `/accounts/{id}` becomes `/accounts/{}`, as the router names it. */
const blank = (path: string): string => path.replace(/\{[^}/]*\}/g, "{}");

function failureOf({ status, retryAfter }: RequestEffect): { status: number; headers: Record<string, string>; body: Json } {
  if (status === 429) return { status, headers: { "Retry-After": String(retryAfter ?? 10) }, body: { message: " Rate Limit Exceeded " } };
  const reason = STATUS_CODES[status!] ?? "Server error";
  const error = status === 500 ? new ApiError(500, "500.0 Internal Fault", "An internal fault occurred.") : new ApiError(status!, `${status} ${reason}`, `${reason}.`);
  return { status: status!, headers: {}, body: error.body };
}
