import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type CustomHandler, type CustomHandlers, Reply, badRequest, startEmulator } from "../src/index.ts";
import { tenant } from "./helpers.ts";

const change = { identityId: "x", encryptedPassword: "eA==", publicKeyId: "k", accountId: "a", sourceId: "s" };
const owner = (t: ReturnType<typeof tenant>) => ({ type: "IDENTITY", id: t.emulator.adminId });

test("a handler fills in what the emulator does not support, in every API version", () => {
  const without = tenant();
  assert.equal(without.raw("POST", "/v2025/set-password", change).status, 501);
  const t = tenant({
    handlers: {
      "POST /set-password": (ctx) => {
        ctx.collection("/my-password-changes").put({ id: ctx.body.accountId, at: ctx.now() });
        return { requestId: "r1", state: "IN_PROGRESS", secret: "not in the spec" };
      },
    },
  });
  for (const path of ["/v2025/set-password", "/beta/set-password", "/set-password/v1"]) {
    const response = t.raw("POST", path, change);
    assert.equal(response.status, 202, path);
    assert.equal(response.headers["X-Emulator-Fidelity"], "custom");
    assert.deepEqual(response.body, { requestId: "r1", state: "IN_PROGRESS" });
  }
  assert.equal(t.emulator.store.collection("/my-password-changes").size, 1);
  assert.equal(without.raw("POST", "/v2025/set-password", change).status, 501, "the other tenant has no handler");

  t.emulator.reset();
  assert.equal(t.emulator.store.collection("/my-password-changes").size, 0);
  assert.equal(t.raw("POST", "/v2025/set-password", change).status, 202, "a reset keeps the handler");
});

test("a handler adds a rule, and next() does the rest", () => {
  const t = tenant({
    handlers: {
      "POST /roles": (ctx, next) => {
        if (!ctx.body.description) throw badRequest("A description is required.");
        return next();
      },
      // One that has rules of its own, by {id}, and one that is served from the spec alone.
      "GET /roles/{id}": (_, next) => ({ ...next(), description: "changed" }),
      "GET /tagged-objects": (_, next) => new Reply(next(), { headers: { "X-Mine": "yes" } }),
    },
  });
  assert.equal(t.fails(400, "POST", "/v2025/roles", { name: "R", owner: owner(t) }), "A description is required.");
  assert.equal(t.raw("POST", "/v2025/roles", { name: "R", owner: owner(t) }).headers["X-Emulator-Fidelity"], "custom");
  const role = t.api("POST", "/v2025/roles", { name: "R", description: "d", owner: owner(t) });
  assert.equal(t.named("/roles", "R").id, role.id);
  assert.equal(t.api("GET", `/v3/roles/${role.id}`).description, "changed");
  assert.equal(t.named("/roles", "R").description, "d", "only the answer changed");
  assert.equal(t.fails(404, "GET", "/v3/roles/nope").includes("nope"), true);
  const tagged = t.raw("GET", "/v2025/tagged-objects");
  assert.equal(tagged.headers["X-Mine"], "yes");
  assert.deepEqual(tagged.body, []);
});

test("next() still says no when the emulator cannot do it", () => {
  const t = tenant({ handlers: { "POST /set-password": (_, next) => next() } });
  const response = t.raw("POST", "/v2025/set-password", change);
  assert.equal(response.status, 501);
  assert.equal(response.headers["X-Emulator-Fidelity"], "unsupported");
});

test("login, incidents, permissions and required fields come before a handler", () => {
  let calls = 0;
  const t = tenant({ handlers: { "POST /roles": (_, next) => (calls++, next()) } });
  const body = { name: "R", owner: owner(t) };
  t.fails(400, "POST", "/v2025/roles", { name: "R" });
  t.emulator.incidents.turnOn("api-down");
  t.fails(503, "POST", "/v2025/roles", body);
  t.emulator.incidents.turnOff("api-down");
  const pat = t.api("POST", "/v2025/personal-access-tokens", { name: "read only", scope: ["idn:role-unchecked:read"] });
  t.as(pat.id, pat.secret);
  t.fails(403, "POST", "/v2025/roles", body);
  const { pathname, searchParams } = new URL("http://x/v2025/roles");
  assert.equal(t.emulator.handle({ method: "POST", pathname, query: searchParams, headers: {}, body }).status, 401);
  assert.equal(calls, 0);
});

test("a handler that would never be called stops the start", () => {
  const start = (handlers: CustomHandlers) => () => tenant({ handlers });
  const ok: CustomHandler = () => ({});
  assert.throws(start({ "POST /set-pasword": ok }), /"POST \/set-pasword" cannot be used. SailPoint's API has no such operation/);
  assert.throws(start({ "PUT /roles": ok }), /SailPoint's API has only .*POST.* there/);
  assert.throws(start({ "GET /v2025/roles/{id}": ok }), /Leave the API version out.*"GET \/roles\/\{\}"/);
  assert.throws(start({ "GET /roles/v1": ok }), /Leave the API version out.*"GET \/roles"/);
  assert.throws(start({ "/roles": ok }), /Name it like/);
  assert.throws(start({ "GET /roles/{id}": ok, "GET /roles/{}": ok }), /another one for the same operation/);
  assert.throws(start({ "GET /roles": {} as never }), /not a function/);
});

test("an async handler fails with the reason", async () => {
  const t = await startEmulator({ handlers: { "GET /roles": async () => { throw new Error("later"); } } });
  try {
    assert.throws(() => tenant({ handlers: { "GET /roles": async () => [] } }).raw("GET", "/v3/roles"), /"GET \/roles" returned a promise/);
    const { access_token } = await (await fetch(`${t.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", client_id: t.clientId, client_secret: t.clientSecret }) })).json();
    const response = await fetch(`${t.url}/v3/roles`, { headers: { authorization: `Bearer ${access_token}` } });
    assert.equal(response.status, 500);
    assert.match(await response.text(), /cannot be async/);
  } finally {
    await t.close();
  }
});

test("two tenants run side by side and share nothing", async () => {
  const [acme, clinic] = await Promise.all([startEmulator({ log: undefined }), startEmulator({ company: "harbor-clinic" })]);
  try {
    assert.notEqual(acme.url, clinic.url);
    const before = JSON.stringify(clinic.emulator.store.snapshot());
    acme.incidents.turnOn("api-down");
    acme.advance(600);
    acme.emulator.store.collection("/roles").all()[0]!.name = "Changed";
    assert.equal(JSON.stringify(clinic.emulator.store.snapshot()), before);
    assert.ok(acme.emulator.store.clock.time - clinic.emulator.store.clock.time >= 599_000);
    acme.reset();
    assert.deepEqual(acme.incidents.list(), []);
    assert.ok(Math.abs(acme.emulator.store.clock.time - Date.now()) < 1000);
    for (const seconds of [0, -1, 1.5, 9e12]) assert.throws(() => acme.advance(seconds), /The clock/);
  } finally {
    await Promise.all([acme.close(), clinic.close()]);
  }
});

test("close stops the server and writes the data file, and can be called twice", async () => {
  const dataFile = join(mkdtempSync(join(tmpdir(), "library-")), "state.json");
  const t = await startEmulator({ dataFile });
  const port = Number(new URL(t.url).port);
  await assert.rejects(startEmulator({ port }), { code: "EADDRINUSE" });
  t.emulator.store.setValue("/mine", 1);
  await t.close();
  await t.close();
  assert.ok(existsSync(dataFile));
  assert.equal(JSON.parse(readFileSync(dataFile, "utf8")).values["/mine"], 1);
  await assert.rejects(fetch(t.url));
});

test("a wrong option rejects", async () => {
  await assert.rejects(startEmulator({ company: "nope" }), /nope/);
});
