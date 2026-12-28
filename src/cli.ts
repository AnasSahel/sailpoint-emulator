#!/usr/bin/env node
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { DEFAULT_CLIENT_ID, DEFAULT_CLIENT_SECRET } from "./auth.ts";
import { type Config, Emulator } from "./emulator.ts";
import { bundledIncidents } from "./incidents.ts";
import { DEFAULT_COMPANY, PackError, bundledCompanies } from "./pack.ts";
import { createServer } from "./server.ts";

const HELP = `Emulates a SailPoint Identity Security Cloud tenant on your machine.

Usage: sailpoint-emulator [options]

  -p, --port <n>            Port to listen on (default 8080, 0 picks a free one)
      --host <address>      Address to listen on (default 127.0.0.1)
      --company <name>      Company to load: ${bundledCompanies().join(", ")}, or the path of a folder (default ${DEFAULT_COMPANY})
      --incident <name>     Start with something broken: ${bundledIncidents().join(", ")}, or the path of a file. Repeat it for several
      --org <name>          Tenant name (default: the company's)
      --data <file>         Keep state in this JSON file between runs
      --empty               Start without a company: no people, no access
      --job-seconds <n>     How long aggregations, exports and imports take (default 0, at once)
      --rate-limit <n>      Answer 429 after n requests in 10 seconds (SailPoint allows 100)
      --enforce-experimental  Require the X-SailPoint-Experimental header, as SailPoint does
      --tls-key <file>      Serve HTTPS with this key...
      --tls-cert <file>     ...and this certificate
  -q, --quiet               Do not log requests
  -h, --help                Show this help
`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function integer(name: string, value: string): number {
  if (!/^\d+$/.test(value)) fail(`--${name} must be a whole number, got "${value}".`);
  return Number(value);
}

function options() {
  try {
    return parseArgs({
      options: {
        port: { type: "string", short: "p", default: process.env.PORT ?? "8080" }, host: { type: "string", default: process.env.HOST ?? "127.0.0.1" }, company: { type: "string" }, org: { type: "string" }, incident: { type: "string", multiple: true, default: [] }, data: { type: "string" }, empty: { type: "boolean", default: false },
        "job-seconds": { type: "string", default: "0" }, "rate-limit": { type: "string", default: "0" }, "enforce-experimental": { type: "boolean", default: false }, "tls-key": { type: "string" }, "tls-cert": { type: "string" }, quiet: { type: "boolean", short: "q", default: false }, help: { type: "boolean", short: "h", default: false },
      },
    }).values;
  } catch (error) {
    return fail(`${(error as Error).message}\n\n${HELP}`);
  }
}

const args = options();
if (args.help) {
  console.log(HELP);
  process.exit(0);
}
const { "tls-key": key, "tls-cert": cert } = args;
if (Boolean(key) !== Boolean(cert)) fail("--tls-key and --tls-cert go together.");

if (args.empty && args.company) fail("--empty and --company do not go together.");

function start(config: Partial<Config>): Emulator {
  try {
    return new Emulator(config);
  } catch (error) {
    if (error instanceof PackError) return fail(error.message);
    throw error;
  }
}

const emulator = start({ ...(args.company !== undefined && { company: args.company }), ...(args.org !== undefined && { org: args.org }), dataFile: args.data, empty: args.empty, incidents: args.incident, jobSeconds: integer("job-seconds", args["job-seconds"]), rateLimit: integer("rate-limit", args["rate-limit"]), enforceExperimental: args["enforce-experimental"] });
const server = createServer(emulator, { tls: key && cert ? { key: readFileSync(key), cert: readFileSync(cert) } : undefined, log: args.quiet ? undefined : (line) => console.log(line) });

server.on("error", (error: NodeJS.ErrnoException) => fail(error.code === "EADDRINUSE" ? `Port ${args.port} is in use. Pick another with --port.` : error.message));
server.listen(integer("port", args.port), args.host, () => {
  const { port } = server.address() as AddressInfo;
  const host = ["127.0.0.1", "0.0.0.0", "::"].includes(args.host) ? "localhost" : args.host;
  const incidents = emulator.incidents.list();
  console.log(`SailPoint emulator: tenant "${emulator.config.org}"${emulator.pack ? `, company ${emulator.pack.name} ${emulator.pack.version},` : ""} is ready. Point the sail CLI or an SDK at it with:

  export SAIL_BASE_URL=${key ? "https" : "http"}://${host}:${port}
  export SAIL_CLIENT_ID=${DEFAULT_CLIENT_ID}
  export SAIL_CLIENT_SECRET=${DEFAULT_CLIENT_SECRET}
${incidents.length ? `
Broken on purpose: ${incidents.map((i) => i.id).join(", ")}. See GET /_emulator/incidents.
` : ""}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    emulator.store.flush();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
