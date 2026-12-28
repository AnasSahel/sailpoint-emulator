import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type * as Sdk from "sailpoint-api-client";
import type { Upload } from "../src/context.ts";
import { Emulator } from "../src/emulator.ts";
import { bundledIncidents } from "../src/incidents.ts";
import { bundledCompanies } from "../src/pack.ts";
import type { Json } from "../src/schema.ts";
import { credentials, listen, run, tenant } from "./helpers.ts";

const sdk: typeof Sdk = createRequire(import.meta.url)("sailpoint-api-client");
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const incident = (...effects: Json[]) => ({ format: 1, name: "Test", version: "1.0.0", effects });
const file = (name: string, content: Json) => {
  const path = join(mkdtempSync(join(tmpdir(), "incident-")), name);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};

type Tenant = ReturnType<typeof tenant>;
const taskOf = (t: Tenant, id: string) => t.api("GET", `/v2025/task-status/${id}`);
const accountsOn = (t: Tenant, name: string) => t.emulator.store.collection("/accounts").all().filter((a) => a.sourceName === name || a.sourceId === t.named("/sources", name).id).length;

/** Loads `count` new people from a CSV into Acme's HR source, and returns the task and its status. */
function loadPeople(t: Tenant, count: number) {
  const source = t.named("/sources", "HR System");
  const row = t.emulator.store.collection("/accounts").find((a) => a.sourceId === source.id)!.attributes;
  const rows = Array.from({ length: count }, (_, i) => ({ ...row, employeeId: `90${i}`, email: `new${i}@acme.example`, displayName: `New ${i}` }));
  const csv = [Object.keys(row).join(","), ...rows.map((r) => Object.values(r).map((v) => `"${v}"`).join(","))].join("\n");
  const upload: Upload = { filename: "hr.csv", content: Buffer.from(csv) };
  const authorization = `Bearer ${t.emulator.auth.token({ grant_type: "client_credentials", client_id: credentials.clientId, client_secret: credentials.clientSecret }).access_token}`;
  const response = t.emulator.handle({ method: "POST", pathname: `/v2025/sources/${source.id}/load-accounts`, query: new URLSearchParams(), headers: { authorization }, files: { file: upload } });
  assert.equal(response.status, 202, JSON.stringify(response.body));
  const { id } = response.body.task;
  return { task: taskOf(t, id), status: t.api("GET", `/beta/account-aggregations/${id}/status`) };
}

for (const company of bundledCompanies()) {
  test(`${company}: every bundled incident can be turned on and off, and leaves no trace`, () => {
    const { emulator } = tenant({ company });
    // Health checks are stamped with the time.
    const state = () => JSON.stringify(emulator.store.snapshot(), (key, v) => (key === "since" ? undefined : v));
    const before = state();
    for (const name of bundledIncidents()) {
      emulator.incidents.turnOn(name);
      assert.notEqual(state(), before, name);
      assert.equal(emulator.incidents.turnOff(name), true);
      assert.equal(state(), before, name);
    }
  });
}

test("an error replaces the answer as often as asked, and nothing is changed", () => {
  const t = tenant();
  t.emulator.incidents.turnOnCustom(incident({ type: "request", method: "POST", path: "/tags", status: 503, times: 2 }));
  const body = { name: "Late", tagCategoryRefs: [] };
  const tags = () => t.emulator.store.collection("/tags").size;
  const before = tags();
  for (let i = 0; i < 2; i++) {
    const response = t.raw("POST", "/v2025/tags", body);
    assert.equal(response.status, 503);
    assert.equal(response.headers["X-Emulator-Incident"], "test");
    assert.equal(response.body.messages[0].text, "Service Unavailable.");
  }
  assert.equal(tags(), before);
  t.api("GET", "/v2025/tags");
  const healed = t.raw("POST", "/v2025/tags", body);
  assert.ok(healed.status < 300);
  assert.equal(healed.headers["X-Emulator-Incident"], undefined);
  assert.equal(tags(), before + 1);
  assert.deepEqual(t.emulator.incidents.list()[0]!.hits, [2]);
});

test("a path covers all API versions, and only itself", () => {
  const t = tenant();
  t.emulator.incidents.turnOnCustom(incident({ type: "request", path: "/roles/{id}", status: 500 }));
  const { id } = t.named("/roles", t.emulator.store.collection("/roles").all()[0]!.name);
  for (const url of [`/v3/roles/${id}`, `/v2025/roles/${id}`, `/roles/v1/${id}`]) assert.equal(t.fails(500, "GET", url), "An internal fault occurred.");
  t.api("GET", "/v2025/roles");
});

test("a 429 looks like SailPoint's", () => {
  const t = tenant({ incidents: ["rate-limited"] });
  const response = t.raw("GET", "/v2025/roles");
  assert.equal(response.status, 429);
  assert.equal(response.headers["Retry-After"], "1");
  assert.deepEqual(response.body, { message: " Rate Limit Exceeded " });
});

test("of two incidents, the last one turned on wins, and a delay adds to an error", () => {
  const t = tenant();
  t.emulator.incidents.turnOn("api-down");
  t.emulator.incidents.turnOn("rate-limited");
  t.emulator.incidents.turnOn("slow-api");
  const response = t.raw("GET", "/v2025/roles");
  assert.equal(response.status, 429);
  assert.equal(response.delayMs, 3000);
  assert.equal(response.headers["X-Emulator-Incident"], "rate-limited,slow-api");
  for (let i = 0; i < 2; i++) t.fails(429, "GET", "/v2025/roles");
  t.fails(503, "GET", "/v2025/roles");
  // Turning one on again starts it again, and makes it the last.
  t.emulator.incidents.turnOn("api-down");
  t.emulator.incidents.turnOn("rate-limited");
  t.fails(429, "GET", "/v2025/roles");
  t.emulator.incidents.turnOn("api-down");
  t.fails(503, "GET", "/v2025/roles");
});

test("maintenance: reads work, writes do not", () => {
  const t = tenant({ incidents: ["maintenance"] });
  const { id } = t.emulator.store.collection("/roles").all()[0]!;
  t.api("GET", `/v2025/roles/${id}`);
  t.fails(503, "POST", "/v2025/roles", {});
  t.fails(503, "PATCH", `/v2025/roles/${id}`, []);
  t.fails(503, "DELETE", `/v2025/roles/${id}`);
});

test("a delay also makes an ordinary error late", () => {
  const t = tenant({ incidents: ["slow-api"] });
  const response = t.raw("GET", "/v2025/roles/nope");
  assert.equal(response.status, 404);
  assert.equal(response.delayMs, 3000);
});

test("expired credentials: unhealthy source, failed test, failed aggregation, then well again", () => {
  const t = tenant();
  const source = t.named("/sources", "Active Directory");
  const other = t.emulator.store.collection("/sources").find((s) => s.connectionType === "direct" && s.id !== source.id)!;
  const check = (s = source) => t.api("POST", `/v2025/sources/${s.id}/connector/check-connection`);
  const load = () => taskOf(t, t.api("POST", `/v2025/sources/${source.id}/load-accounts`).task.id);
  const health = () => t.api("GET", `/v2025/sources/${source.id}`);
  assert.equal(check().status, "SUCCESS");
  assert.equal(load().completionStatus, "SUCCESS");
  const before = health();

  t.emulator.incidents.turnOnCustom(incident({ type: "connection", source: "Active Directory", message: "Invalid credentials" }));
  assert.equal(check().status, "FAILURE");
  assert.equal(check().details.error, "Invalid credentials");
  assert.equal(check(other).status, "SUCCESS");
  assert.equal(health().healthy, false);
  assert.equal(t.api("GET", `/v2025/sources/${source.id}/source-health`).status, "SOURCE_STATE_ERROR_SOURCE");
  const failed = load();
  assert.equal(failed.completionStatus, "ERROR");
  assert.equal(failed.messages[0].localizedText.message, "Invalid credentials");
  assert.equal(taskOf(t, t.api("POST", `/beta/entitlements/aggregate/sources/${source.id}`).id).completionStatus, "ERROR");
  t.fails(501, "POST", `/v2025/sources/${source.id}/connector/peek-resource-objects`, {});

  t.emulator.incidents.turnOff("test");
  assert.equal(check().status, "SUCCESS");
  assert.equal(load().completionStatus, "SUCCESS");
  assert.deepEqual({ ...health(), since: before.since }, before);
});

test("a source made during an outage is broken too, and one loaded from files is not", () => {
  const t = tenant({ incidents: ["expired-credentials"] });
  const made = t.api("POST", "/v2025/sources", { name: "New", owner: { type: "IDENTITY", id: t.emulator.adminId }, connector: "jdbc-angularsc" });
  assert.equal(t.api("GET", `/v2025/sources/${made.id}`).healthy, false);
  const hr = t.named("/sources", "HR System");
  assert.equal(hr.healthy, true);
  assert.match(t.fails(501, "POST", `/v2025/sources/${hr.id}/connector/check-connection`), /loaded from files/);
  assert.equal(loadPeople(t, 1).task.completionStatus, "SUCCESS");
});

test("a failed aggregation changes no account", () => {
  const t = tenant({ incidents: ["aggregation-fails"] });
  const before = accountsOn(t, "HR System");
  const { task, status } = loadPeople(t, 10);
  assert.equal(task.completionStatus, "ERROR");
  assert.ok(task.completed);
  assert.equal(status.status, "TERMINATED");
  assert.equal(accountsOn(t, "HR System"), before);
});

test("an aggregation that stops partway keeps what it loaded", () => {
  const t = tenant({ incidents: ["aggregation-stops"] });
  const before = accountsOn(t, "HR System");
  const { task, status } = loadPeople(t, 10);
  assert.equal(task.completionStatus, "TERMINATED");
  assert.equal(task.percentComplete, 40);
  assert.equal(status.status, "CANCELLED");
  assert.equal(accountsOn(t, "HR System"), before + 4);
  t.emulator.incidents.turnOff("aggregation-stops");
  assert.equal(loadPeople(t, 10).task.completionStatus, "SUCCESS");
  assert.equal(accountsOn(t, "HR System"), before + 10);
});

test("a stalled aggregation never ends, but the next one can", () => {
  const t = tenant({ incidents: ["aggregation-stalls"] });
  const { task, status } = loadPeople(t, 10);
  assert.equal(task.completionStatus, null);
  assert.equal(task.completed, null);
  assert.equal(task.percentComplete, 40);
  assert.equal(status.status, "ACCOUNTS_COLLECTED");
  assert.deepEqual([status.totalAccounts, status.processedAccounts], [10, 4]);
  t.emulator.incidents.turnOff("aggregation-stalls");
  assert.equal(loadPeople(t, 10).task.completionStatus, "SUCCESS");
  assert.equal(taskOf(t, task.id).completed, null);
});

test("a reset returns to the incidents chosen at start", () => {
  const own = file("tags-down.json", incident({ type: "request", path: "/tags", status: 502, times: 1 }));
  const t = tenant({ incidents: [own, "expired-credentials"] });
  const ids = () => t.emulator.incidents.list().map((i) => i.id);
  t.fails(502, "GET", "/v2025/tags");
  t.api("GET", "/v2025/tags");
  t.emulator.incidents.turnOff("expired-credentials");
  t.emulator.incidents.turnOn("api-down");
  t.emulator.reset();
  assert.deepEqual(ids(), ["tags-down", "expired-credentials"]);
  assert.equal(t.named("/sources", "Active Directory").healthy, false);
  t.fails(502, "GET", "/v2025/tags");
  // A file given at start is known by name from then on.
  t.emulator.incidents.turnOff("tags-down");
  t.emulator.incidents.turnOn("tags-down");
  assert.deepEqual(ids(), ["expired-credentials", "tags-down"]);
});

test("a data file remembers what is broken", () => {
  const dataFile = join(mkdtempSync(join(tmpdir(), "incident-")), "state.json");
  const first = new Emulator({ dataFile });
  first.incidents.turnOn("expired-credentials");
  first.store.flush();
  const second = new Emulator({ dataFile, incidents: ["slow-api"] });
  assert.deepEqual(second.incidents.list().map((i) => i.id), ["expired-credentials", "slow-api"]);
  second.incidents.turnOff("expired-credentials");
  assert.ok(second.store.collection("/sources").all().every((s) => s.healthy));
});

test("a mistake in an incident is refused, and says where it is", () => {
  const { emulator } = tenant();
  const cases: [Json, RegExp][] = [
    ["x", /must be an object/],
    [{ ...incident(), format: 2 }, /format must be 1/],
    [incident(), /effects is empty/],
    [{ ...incident({ type: "request", status: 500 }), nope: 1 }, /nope is not a known field/],
    [incident({ type: "flood" }), /effects\[0\]\.type must be one of/],
    [incident({ type: "toString" }), /effects\[0\]\.type must be one of/],
    [incident({ type: "request" }), /needs a status, a delayMs or both/],
    [incident({ type: "request", status: 404 }), /429 or from 500 to 599/],
    [incident({ type: "request", status: 501 }), /cannot be 501/],
    [incident({ type: "request", status: 503, retryAfter: 1 }), /retryAfter goes with status 429/],
    [incident({ type: "request", status: 500, times: 1.5 }), /times must be a whole number/],
    [incident({ type: "request", delayMs: 9e9 }), /delayMs must be a whole number/],
    [incident({ type: "request", status: 500, path: "/rolls" }), /has no path "\/rolls"/],
    [incident({ type: "request", status: 500, path: "/v2025/roles" }), /without the API version/],
    [incident({ type: "request", status: 500, path: "/roles", method: "DELETE" }), /has no DELETE\. It has: GET, POST/],
    [incident({ type: "connection", source: "Nope", message: "x" }), /no source "Nope"\. Known: .*HR System/],
    [incident({ type: "connection", source: "HR System", message: "x" }), /loaded from files/],
    [incident({ type: "aggregation", outcome: "stall" }), /atPercent goes with/],
    [incident({ type: "aggregation", outcome: "fail", atPercent: 3 }), /atPercent goes with/],
    [incident({ type: "aggregation", outcome: "stop", atPercent: 100 }), /from 0 to 99/],
    [incident({ type: "aggregation", outcome: "stop", atPercent: 40, seconds: 60 }), /seconds goes with "stall" only/],
    [incident({ type: "aggregation", outcome: "stall", atPercent: 40, seconds: 0 }), /seconds must be a whole number/],
  ];
  for (const [value, message] of cases) assert.throws(() => emulator.incidents.turnOnCustom(value), message);
  assert.deepEqual(emulator.incidents.list(), []);
  assert.throws(() => tenant({ incidents: ["nope"] }), /There is no incident "nope"\. Available: .*api-down/);
  assert.throws(() => tenant({ incidents: ["api-down", "api-down"] }), /chosen twice/);
  assert.throws(() => tenant({ incidents: [file("bad.json", "{")] }), /bad\.json cannot be used/);
  // The same file can fit one company and not another.
  const directory = file("directory.json", incident({ type: "connection", source: "Active Directory", message: "x" }));
  tenant({ incidents: [directory] });
  assert.throws(() => tenant({ incidents: [directory], empty: true }), /no source "Active Directory"\. Known: none/);
});

test("over HTTP: on, off, listed, and always reachable", async () => {
  const server = await listen();
  try {
    const call = async (method: string, path: string, body?: Json) => {
      const response = await fetch(`${server.url}/_emulator/incidents${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await call("POST", "/api-down")).body.id, "api-down");
    const custom = { ...incident({ type: "request", path: "/roles", delayMs: 150 }), name: "Roles are slow" };
    assert.equal((await call("POST", "", custom)).body.id, "roles-are-slow");
    const listed = (await call("GET", "")).body;
    assert.deepEqual(listed.active.map((i: Json) => i.id), ["api-down", "roles-are-slow"]);
    assert.ok(listed.available.includes("slow-api"));
    const { access_token } = await (await fetch(`${server.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", client_id: credentials.clientId, client_secret: credentials.clientSecret }) })).json();
    const roles = () => fetch(`${server.url}/v2025/roles`, { headers: { authorization: `Bearer ${access_token}` } });
    const started = performance.now();
    assert.equal((await roles()).status, 503);
    assert.ok(performance.now() - started >= 145, "the answer came too early");
    assert.equal((await call("DELETE", "/api-down")).status, 200);
    assert.equal((await roles()).status, 200);
    assert.equal((await call("DELETE", "/api-down")).status, 404);
    // A name from a request is never a path.
    for (const name of ["/nope", `/${encodeURIComponent("../packs/acme/pack")}`, `/${encodeURIComponent("./x.json")}`]) assert.equal((await call("POST", name)).status, 400, name);
    assert.equal((await call("POST", "/%zz")).status, 400);
    assert.equal((await call("POST", "", { format: 1 })).status, 400);
    assert.equal((await call("PUT", "/api-down")).status, 404);
  } finally {
    server.close();
  }
});

test("SailPoint's TypeScript SDK retries, and recovers", async () => {
  const server = await listen();
  try {
    const settings = { baseurl: server.url, tokenUrl: `${server.url}/oauth/token`, ...credentials };
    const on = (status: number) => server.emulator.incidents.turnOnCustom(incident({ type: "request", path: "/roles", status, times: 2, ...(status === 429 && { retryAfter: 0 }) }));
    const hits = () => server.emulator.incidents.list()[0]!.hits;

    const config = new sdk.Configuration(settings);
    const list = () => new sdk.RolesApi(config).listRolesV1({ limit: 2 });
    // As it comes, the SDK repeats a read after a 503 but not after a 429.
    on(503);
    assert.equal((await list()).data.length, 2);
    assert.deepEqual(hits(), [2]);
    on(429);
    await assert.rejects(list(), /429/);
    assert.deepEqual(hits(), [1]);

    // The retry module has its function under `default`, in the CommonJS build.
    const { default: addRetries } = sdk.axiosRetry as unknown as { default: (axios: unknown, options: object) => void };
    addRetries(config.axiosInstance, { retries: 3, retryCondition: (error: Json) => error.response?.status === 429 });
    on(429);
    assert.equal((await list()).data.length, 2);
    assert.deepEqual(hits(), [2]);
  } finally {
    server.close();
  }
});

test("the command line explains a bad incident in one line, without a stack trace", async () => {
  const start = (...args: string[]) => run(process.execPath, [cli, "--port", "0", ...args]).then(() => assert.fail("it started"), (error: Error) => error.message);
  const message = await start("--incident", "nope");
  assert.match(message, /There is no incident "nope"/);
  assert.doesNotMatch(message, /\n\s+at /);
});

test("the documentation lists every bundled incident", () => {
  for (const path of ["../README.md", "../incidents/README.md"]) {
    const text = readFileSync(new URL(path, import.meta.url), "utf8");
    for (const name of bundledIncidents()) assert.ok(text.includes(`\`${name}\``), `${path}: ${name}`);
  }
});
