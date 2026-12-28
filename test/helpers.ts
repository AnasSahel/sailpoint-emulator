import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { DEFAULT_CLIENT_ID, DEFAULT_CLIENT_SECRET } from "../src/auth.ts";
import type { Upload } from "../src/context.ts";
import { type Config, Emulator } from "../src/emulator.ts";
import { createServer } from "../src/server.ts";
import type { Json } from "../src/schema.ts";
import type { Obj } from "../src/store.ts";

export const credentials = { clientId: DEFAULT_CLIENT_ID, clientSecret: DEFAULT_CLIENT_SECRET };

/** An emulator to call without HTTP, signed in as the admin. */
export function tenant(config: Partial<Config> = {}) {
  const emulator = new Emulator(config);
  const login = (id: string = DEFAULT_CLIENT_ID, secret: string = DEFAULT_CLIENT_SECRET) => `Bearer ${emulator.auth.token({ grant_type: "client_credentials", client_id: id, client_secret: secret }).access_token}`;
  let authorization = login();
  const raw = (method: string, url: string, body?: Json, files?: Record<string, Upload>) => {
    const { pathname, searchParams } = new URL(url, "http://emulator");
    return emulator.handle({ method, pathname, query: searchParams, headers: { authorization }, body, ...(files && { files }) });
  };
  /** Calls the API and expects success. */
  const api = (method: string, url: string, body?: Json): Json => {
    const response = raw(method, url, body);
    assert.ok(response.status < 300, `${method} ${url}: ${response.status} ${JSON.stringify(response.body)}`);
    return response.body;
  };
  /** Calls the API and expects this error status. Returns the message. */
  const fails = (status: number, method: string, url: string, body?: Json): string => {
    const response = raw(method, url, body);
    assert.equal(response.status, status, `${method} ${url}: ${JSON.stringify(response.body)}`);
    return response.body.messages?.[0]?.text ?? response.body.error ?? "";
  };
  const named = (path: string, name: string): Obj => {
    const found = emulator.store.collection(path).find((x) => x.name === name || x.alias === name);
    assert.ok(found, `no ${name} in ${path}`);
    return found;
  };
  return { emulator, api, raw, fails, named, person: (alias: string) => named("/identities", alias), as: (id: string, secret: string) => (authorization = login(id, secret)) };
}

/** Runs the real HTTP server on a free port. */
export async function listen(config: Partial<Config> = {}) {
  const emulator = new Emulator(config);
  const server = createServer(emulator);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  const env = { ...process.env, SAIL_BASE_URL: url, SAIL_CLIENT_ID: DEFAULT_CLIENT_ID, SAIL_CLIENT_SECRET: DEFAULT_CLIENT_SECRET, SAIL_AUTHTYPE: "pat" };
  return { emulator, url, env, close: () => (server.closeAllConnections(), server.close()) };
}

/** Runs a program and returns what it printed. Fails when the program does. */
export function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(output) : reject(new Error(`${command} ${args.join(" ")} exited with ${code}:\n${output}`))));
  });
}
