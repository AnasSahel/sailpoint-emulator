import { setTimeout as sleep } from "node:timers/promises";
import { type IncomingMessage, type RequestListener, type Server, createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import type { Upload } from "./context.ts";
import { type ApiResponse, Emulator } from "./emulator.ts";
import { ApiError, badRequest, notFound } from "./errors.ts";
import { PackError } from "./pack.ts";
import type { Json } from "./schema.ts";

const MAX_BODY = 50 * 1024 * 1024;

export interface ServerOptions {
  /** PEM files' contents. HTTP is used when unset. */
  tls?: { key: Buffer; cert: Buffer } | undefined;
  log?: ((line: string) => void) | undefined;
}

interface Parsed {
  body: Json;
  fields: Record<string, string>;
  files: Record<string, Upload>;
}

async function readBody(request: IncomingMessage): Promise<Parsed> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ApiError(413, "413 Payload too large", `The request body is over ${MAX_BODY} bytes.`);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const parsed: Parsed = { body: undefined, fields: {}, files: {} };
  if (!raw.length) return parsed;

  const header = request.headers["content-type"] ?? "";
  const type = header.split(";")[0]!.trim().toLowerCase();
  if (type === "application/x-www-form-urlencoded") {
    parsed.fields = Object.fromEntries(new URLSearchParams(raw.toString()));
    parsed.body = parsed.fields;
  } else if (type === "multipart/form-data") {
    const form = await new Response(raw, { headers: { "content-type": header } }).formData().catch(() => {
      throw badRequest("The multipart body is malformed.");
    });
    for (const [name, value] of form) {
      if (typeof value === "string") parsed.fields[name] = value;
      else parsed.files[name] = { filename: value.name, content: Buffer.from(await value.arrayBuffer()) };
    }
    parsed.body = parsed.fields;
  } else if (type === "application/json" || type.endsWith("+json") || type === "") {
    try {
      parsed.body = JSON.parse(raw.toString());
    } catch {
      throw badRequest("The request body is not valid JSON.");
    }
  } else parsed.body = raw;
  return parsed;
}

const json = (status: number, body: Json): ApiResponse => ({ status, headers: {}, body });

/** Turns incidents on and off. Like all of `/_emulator`, no incident can break it. */
function incidents(emulator: Emulator, method: string, pathname: string, body: Json): ApiResponse {
  const [, encoded] = /^\/_emulator\/incidents\/([^/]+)$/.exec(pathname) ?? [];
  let id: string | undefined;
  try {
    id = encoded && decodeURIComponent(encoded);
  } catch {
    throw badRequest("The name of the incident is malformed.");
  }
  try {
    if (id === undefined && pathname === "/_emulator/incidents") {
      if (method === "GET") return json(200, { active: emulator.incidents.list(), available: emulator.incidents.available() });
      if (method === "POST") return json(200, emulator.incidents.turnOnCustom(body));
    } else if (id !== undefined) {
      if (method === "POST") return json(200, emulator.incidents.turnOn(id));
      if (method === "DELETE") {
        if (!emulator.incidents.turnOff(id)) throw notFound(`The incident "${id}" is not on.`);
        return json(200, { status: "off" });
      }
    }
  } catch (error) {
    if (error instanceof PackError) throw badRequest(error.message);
    throw error;
  }
  throw notFound(`No such endpoint: ${method} ${pathname}`);
}

const clockView = ({ store }: Emulator): ApiResponse => json(200, { now: store.now(), frozen: store.clock.frozen });

/** Moves the clock, then does what became due. */
function setClock(emulator: Emulator, body: Json): ApiResponse {
  const known = ["advanceSeconds", "frozen"];
  const fields = typeof body === "object" && body !== null && !Array.isArray(body) ? Object.keys(body) : [];
  if (!fields.length || fields.some((f) => !known.includes(f))) throw badRequest(`Send a JSON object with one or both of: ${known.join(", ")}.`);
  const { advanceSeconds, frozen } = body;
  if (advanceSeconds !== undefined && !(Number.isSafeInteger(advanceSeconds) && advanceSeconds > 0)) throw badRequest("advanceSeconds must be a whole number above 0. The clock only moves forward, and a reset returns to real time.");
  if (frozen !== undefined && typeof frozen !== "boolean") throw badRequest("frozen must be true or false.");
  const { clock } = emulator.store;
  if (advanceSeconds !== undefined && !clock.advance(advanceSeconds * 1000)) throw badRequest("advanceSeconds goes past the year 9998.");
  if (frozen !== undefined) clock.freeze(frozen);
  emulator.jobs.settle();
  return clockView(emulator);
}

async function route(emulator: Emulator, request: IncomingMessage, url: URL): Promise<ApiResponse> {
  const { body, fields, files } = await readBody(request);
  const method = request.method ?? "GET";
  emulator.jobs.settle();
  switch (`${method} ${url.pathname}`) {
    case "POST /oauth/token": {
      const basic = /^Basic (.+)$/i.exec(request.headers.authorization ?? "")?.[1];
      const [id, secret] = basic ? Buffer.from(basic, "base64").toString().split(/:(.*)/s) : [];
      return json(200, emulator.auth.token({ ...(id && { client_id: id, client_secret: secret ?? "" }), ...Object.fromEntries(url.searchParams), ...fields, ...(typeof body === "object" && !Buffer.isBuffer(body) ? body : {}) }));
    }
    case "GET /oauth/info":
      return json(200, emulator.auth.info(url.origin));
    case "GET /oauth/authorize":
      return { status: 302, headers: { Location: emulator.auth.authorize(url.searchParams) } };
    case "GET /_emulator/health":
      return json(200, { status: "ok", org: emulator.config.org, company: emulator.pack ? { name: emulator.pack.name, version: emulator.pack.version } : null });
    case "POST /_emulator/reset":
      emulator.reset();
      return json(200, { status: "reset" });
    case "GET /_emulator/clock":
      return clockView(emulator);
    case "POST /_emulator/clock":
      return setClock(emulator, body);
    case "GET /_emulator/state":
      return json(200, emulator.store.snapshot());
    case "PUT /_emulator/state":
      emulator.store.restore(body);
      return json(200, { status: "restored" });
  }
  if (/^\/_emulator\/incidents(\/|$)/.test(url.pathname)) return incidents(emulator, method, url.pathname, body);
  return emulator.handle({ method, pathname: url.pathname, query: url.searchParams, headers: request.headers as Record<string, string | undefined>, body, files });
}

export function createServer(emulator: Emulator, options: ServerOptions = {}): Server {
  const scheme = options.tls ? "https" : "http";
  const listener: RequestListener = async (request, response) => {
    const started = performance.now();
    let result: ApiResponse;
    try {
      const url = new URL(request.url ?? "/", `${scheme}://${request.headers.host ?? "localhost"}`);
      result = await route(emulator, request, url);
    } catch (error) {
      if (error instanceof ApiError) result = json(error.status, error.body);
      else {
        console.error(error);
        result = json(500, { detailCode: "500.0 Internal fault", trackingId: "", messages: [{ locale: "en-US", localeOrigin: "DEFAULT", text: `The emulator failed: ${(error as Error).message}` }], causes: [] });
      }
    }
    if (result.delayMs) await sleep(result.delayMs);
    const { status, headers, body } = result;
    const payload = body === undefined || status === 204 ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    response.writeHead(status, { ...(payload && { "Content-Type": "application/json", "Content-Length": String(payload.length) }), ...headers });
    response.end(payload);
    options.log?.(`${request.method} ${request.url?.split("?")[0]} ${status} ${(performance.now() - started).toFixed(0)}ms${headers["X-Emulator-Fidelity"] === "sample" ? " (sample)" : ""}${headers["X-Emulator-Incident"] ? ` (incident: ${headers["X-Emulator-Incident"]})` : ""}`);
  };
  return options.tls ? createHttps(options.tls, listener) : createHttp(listener);
}
