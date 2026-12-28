import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "../src/emulator.ts";
import type { Json } from "../src/schema.ts";
import { evaluate } from "../src/transforms.ts";
import { listen, tenant } from "./helpers.ts";

type Tenant = ReturnType<typeof tenant>;

/** A tenant whose time stands still, so that dates can be compared exactly. */
function stopped(config: Partial<Config> = {}): Tenant {
  const t = tenant(config);
  t.emulator.store.clock.freeze(true);
  return t;
}
const wait = (t: Tenant, minutes: number) => assert.ok(t.emulator.store.clock.advance(minutes * 60_000));
const now = (t: Tenant) => t.emulator.store.now();
const accounts = (t: Tenant) => t.emulator.store.collection("/accounts").all().filter((a) => a.sourceName === "HR System").length;
const taskOf = (t: Tenant, id: string) => t.api("GET", `/v2025/task-status/${id}`);
const statusOf = (t: Tenant, id: string) => t.api("GET", `/beta/account-aggregations/${id}/status`);
const stall = (seconds?: number) => ({ format: 1, name: "Test", version: "1.0.0", effects: [{ type: "aggregation", outcome: "stall", atPercent: 40, ...(seconds && { seconds }) }] });

/** Starts loading `count` new people into Acme's HR source, and returns the ID of the task. */
function load(t: Tenant, count: number, prefix = "9"): string {
  const source = t.named("/sources", "HR System");
  const row = t.emulator.store.collection("/accounts").find((a) => a.sourceId === source.id)!.attributes;
  const rows = Array.from({ length: count }, (_, i) => ({ ...row, employeeId: `${prefix}0${i}`, email: `new${prefix}${i}@acme.example`, displayName: `New ${prefix}${i}` }));
  const csv = [Object.keys(row).join(","), ...rows.map((r) => Object.values(r).map((v) => `"${v}"`).join(","))].join("\n");
  const response = t.raw("POST", `/v2025/sources/${source.id}/load-accounts`, undefined, { file: { filename: "hr.csv", content: Buffer.from(csv) } });
  assert.equal(response.status, 202, JSON.stringify(response.body));
  return response.body.task.id;
}

test("the clock moves forward, stops, and returns to real time on a reset", () => {
  const { emulator } = tenant();
  const { clock } = emulator.store;
  const ahead = () => Math.round((clock.time - Date.now()) / 1000);
  assert.equal(ahead(), 0);
  clock.advance(3_600_000);
  assert.equal(ahead(), 3600);
  clock.freeze(true);
  const at = clock.time;
  clock.advance(1000);
  assert.equal(clock.time, at + 1000);
  clock.freeze(false);
  assert.equal(ahead(), 3601);
  assert.equal(clock.advance(9000 * 365 * 86_400_000), false);
  emulator.reset();
  assert.equal(ahead(), 0);
});

test("dates, searches, transforms and expiry dates follow the clock. A token in use does not", () => {
  const t = stopped();
  const role = t.emulator.store.collection("/roles").all()[0]!;
  t.api("PATCH", `/v2025/roles/${role.id}`, [{ op: "replace", path: "/description", value: "Changed" }]);
  const recent = () => t.api("POST", "/v2025/search", { indices: ["roles"], query: { query: `modified:[now-1d TO now] AND id:${role.id}` } }).length;
  assert.equal(recent(), 1);
  const pat = t.api("POST", "/v2025/personal-access-tokens", { name: "Short", expirationDate: new Date(t.emulator.store.clock.time + 86_400_000).toISOString() });
  t.as(pat.id, pat.secret);

  wait(t, 10 * 24 * 60);
  assert.equal(recent(), 0);
  assert.equal(t.api("POST", "/v2025/tags", { name: "Later", tagCategoryRefs: [] }).created, now(t));
  const day = evaluate({ type: "dateMath", attributes: { expression: "now-1d/d" } }, { store: t.emulator.store, identity: t.person("omar.haddad") });
  assert.equal(day.slice(0, 10), new Date(t.emulator.store.clock.time - 86_400_000).toISOString().slice(0, 10));
  assert.throws(() => t.as(pat.id, pat.secret), /expired/);
});

test("two emulators have separate clocks", () => {
  const [a, b] = [stopped(), stopped()];
  const before = now(b);
  wait(a, 60);
  assert.equal(now(b), before);
  assert.equal(b.api("POST", "/v2025/tags", { name: "B", tagCategoryRefs: [] }).created, before);
});

test("an aggregation takes its time, and is dated when it was due", () => {
  const t = stopped({ jobSeconds: 600 });
  const before = accounts(t);
  const start = t.emulator.store.clock.time;
  const id = load(t, 10);
  assert.deepEqual([taskOf(t, id).percentComplete, taskOf(t, id).completed, statusOf(t, id).status], [0, null, "STARTED"]);
  wait(t, 4);
  assert.deepEqual([taskOf(t, id).percentComplete, statusOf(t, id).status, accounts(t)], [40, "STARTED", before]);
  wait(t, 60);
  const task = taskOf(t, id);
  assert.deepEqual([task.percentComplete, task.completionStatus, statusOf(t, id).status, accounts(t)], [100, "SUCCESS", "COMPLETED", before + 10]);
  assert.equal(task.completed, new Date(start + 600_000).toISOString());
});

test("jobs end in the order in which they are due", () => {
  const t = stopped({ jobSeconds: 600 });
  const first = load(t, 1, "8");
  wait(t, 1);
  const second = load(t, 2, "7");
  wait(t, 9);
  assert.deepEqual([taskOf(t, first).completionStatus, taskOf(t, second).completionStatus], ["SUCCESS", null]);
  wait(t, 60);
  const [a, b] = [taskOf(t, first), taskOf(t, second)];
  assert.equal(Date.parse(b.completed) - Date.parse(a.completed), 60_000);
  assert.equal(b.attributes.total - a.attributes.total, 2);
});

test("entitlements take their time too", () => {
  const t = stopped({ jobSeconds: 60 });
  const source = t.named("/sources", "Active Directory");
  const has = () => t.emulator.store.collection("/entitlements").all().some((e) => e.value === "CN=New");
  const { id } = t.raw("POST", `/beta/entitlements/aggregate/sources/${source.id}`, undefined, { file: { filename: "groups.csv", content: Buffer.from('id,name\n"CN=New",New') } }).body;
  assert.equal(has(), false);
  wait(t, 1);
  assert.equal(taskOf(t, id).completionStatus, "SUCCESS");
  assert.equal(has(), true);
});

test("a stall with a duration ends, and the rest is loaded", () => {
  for (const jobSeconds of [0, 600]) {
    const t = stopped({ jobSeconds });
    const before = accounts(t);
    t.emulator.incidents.turnOnCustom(stall(1800));
    const id = load(t, 10);
    // It gets to 40% first, which takes 4 of the 10 minutes.
    wait(t, (jobSeconds / 60) * 0.4 + 1);
    let status = statusOf(t, id);
    assert.deepEqual([taskOf(t, id).percentComplete, status.status, status.totalAccounts, status.processedAccounts, accounts(t)], [40, "ACCOUNTS_COLLECTED", 10, 4, before + 4]);
    wait(t, 28);
    assert.equal(taskOf(t, id).percentComplete, 40);
    wait(t, 1 + (jobSeconds / 60) * 0.6);
    status = statusOf(t, id);
    const task = taskOf(t, id);
    assert.deepEqual([task.percentComplete, task.completionStatus, status.status, accounts(t)], [100, "SUCCESS", "COMPLETED", before + 10]);
    assert.deepEqual([task.attributes.created, task.attributes.updated], [10, 0]);
  }
});

test("a stall without a duration never ends", () => {
  const t = stopped({ incidents: ["aggregation-stalls"] });
  const id = load(t, 10);
  wait(t, 365 * 24 * 60);
  assert.deepEqual([taskOf(t, id).percentComplete, taskOf(t, id).completed], [40, null]);
});

test("an aggregation that stops partway takes only that part of the time", () => {
  const t = stopped({ jobSeconds: 600, incidents: ["aggregation-stops"] });
  const before = accounts(t);
  const id = load(t, 10);
  wait(t, 3);
  assert.deepEqual([taskOf(t, id).percentComplete, accounts(t)], [30, before]);
  wait(t, 1);
  assert.deepEqual([taskOf(t, id).completionStatus, taskOf(t, id).percentComplete, accounts(t)], ["TERMINATED", 40, before + 4]);
});

test("a source deleted meanwhile, or a task that was cleared, ends the aggregation", () => {
  const t = stopped({ jobSeconds: 600 });
  const made = t.api("POST", "/v2025/sources", { name: "Short-lived", owner: { type: "IDENTITY", id: t.emulator.adminId }, connector: "delimited-file" });
  const orphan = t.api("POST", `/v2025/sources/${made.id}/load-accounts`).task.id;
  t.api("DELETE", `/v2025/sources/${made.id}`);
  const before = accounts(t);
  const cleared = load(t, 5);
  wait(t, 5);
  t.api("PATCH", `/v2025/task-status/${cleared}`, [{ op: "replace", path: "/completionStatus", value: "TERMINATED" }, { op: "replace", path: "/completed", value: now(t) }]);
  wait(t, 5);
  assert.deepEqual([taskOf(t, orphan).completionStatus, statusOf(t, orphan).status], ["TERMINATED", "TERMINATED"]);
  assert.deepEqual([taskOf(t, cleared).completionStatus, statusOf(t, cleared).status, accounts(t)], ["TERMINATED", "CANCELLED", before]);
});

test("config export and import take their time", () => {
  const t = stopped({ jobSeconds: 60 });
  const { jobId } = t.api("POST", "/v2025/sp-config/export", { includeTypes: ["TRANSFORM"] });
  const url = `/v2025/sp-config/export/${jobId}`;
  assert.equal(t.api("GET", url).status, "IN_PROGRESS");
  t.fails(404, "GET", `${url}/download`);
  wait(t, 1);
  assert.equal(t.api("GET", url).status, "COMPLETE");
  const bundle = t.api("GET", `${url}/download`);
  const { name } = bundle.objects.find((o: Json) => !o.object.internal).object;
  t.emulator.store.collection("/transforms").delete(t.named("/transforms", name));

  const has = () => t.emulator.store.collection("/transforms").all().some((x) => x.name === name);
  const job = t.api("POST", "/v2025/sp-config/import", { data: JSON.stringify(bundle) }).jobId;
  assert.equal(has(), false);
  wait(t, 1);
  assert.equal(t.api("GET", `/v2025/sp-config/import/${job}`).status, "COMPLETE");
  assert.equal(has(), true);
});

test("a restart in the middle of a job changes nothing, and a reset removes the job", () => {
  const dataFile = join(mkdtempSync(join(tmpdir(), "clock-")), "state.json");
  const first = stopped({ dataFile, jobSeconds: 600 });
  const before = accounts(first);
  const id = load(first, 10);
  wait(first, 4);
  first.emulator.store.flush();

  const second = tenant({ dataFile });
  assert.equal(now(second), now(first));
  assert.equal(taskOf(second, id).percentComplete, 40);
  wait(second, 6);
  taskOf(second, id);
  assert.equal(accounts(second), before + 10);

  first.emulator.reset();
  assert.equal(first.emulator.store.clock.frozen, false);
  wait(first, 60);
  first.api("GET", "/v2025/roles");
  assert.equal(accounts(first), before);
});

test("over HTTP: read, move, freeze, and refuse what makes no sense", async () => {
  const server = await listen({ jobSeconds: 600 });
  try {
    const call = async (method: string, body?: Json) => {
      const response = await fetch(`${server.url}/_emulator/clock`, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
      return { status: response.status, body: await response.json() };
    };
    const start = (await call("POST", { frozen: true })).body;
    assert.equal(start.frozen, true);
    const moved = (await call("POST", { advanceSeconds: 240 })).body;
    assert.equal(Date.parse(moved.now) - Date.parse(start.now), 240_000);
    assert.deepEqual((await call("GET")).body, moved);
    for (const body of [undefined, {}, [], { advanceSeconds: 0 }, { advanceSeconds: -5 }, { advanceSeconds: 1.5 }, { advanceSeconds: "60" }, { advanceSeconds: 9e12 }, { frozen: "no" }, { advanceSeconds: 5, now: "2030" }, { advanceSeconds: 5, frozen: 1 }]) {
      assert.equal((await call("POST", body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await call("GET")).body, moved);
    assert.equal((await call("POST", { frozen: false, advanceSeconds: 60 })).body.frozen, false);
  } finally {
    server.close();
  }
});
