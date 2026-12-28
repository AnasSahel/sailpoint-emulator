import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { credentials, listen } from "./helpers.ts";

let server: Awaited<ReturnType<typeof listen>>;
let headers: Record<string, string>;
const post = (path: string, body: BodyInit, extra: Record<string, string> = {}) => fetch(server.url + path, { method: "POST", body, headers: { ...headers, ...extra } });
const secrets = { client_id: credentials.clientId, client_secret: credentials.clientSecret };

before(async () => {
  server = await listen();
  const response = await fetch(`${server.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", ...secrets }) });
  headers = { authorization: `Bearer ${(await response.json()).access_token}` };
});
after(() => server.close());

test("tokens can be requested in every way that clients use", async () => {
  const url = `${server.url}/oauth/token`;
  const form = new FormData();
  for (const [k, v] of Object.entries({ grant_type: "client_credentials", ...secrets })) form.set(k, v);
  const basic = `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString("base64")}`;
  const attempts = [
    fetch(url, { method: "POST", body: form }),
    fetch(`${url}?${new URLSearchParams({ grant_type: "client_credentials", ...secrets })}`, { method: "POST" }),
    fetch(`${url}?grant_type=client_credentials`, { method: "POST", headers: { authorization: basic } }),
  ];
  for (const response of await Promise.all(attempts)) assert.equal(response.status, 200);
  assert.equal((await fetch(url, { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", client_id: "x", client_secret: "y" }) })).status, 401);
});

test("the browser login works with PKCE, once per code", async () => {
  const verifier = "a".repeat(64);
  const redirect_uri = "http://localhost:3000/callback";
  const { authorizeEndpoint } = await (await fetch(`${server.url}/oauth/info`)).json();
  const query = new URLSearchParams({ client_id: "sailapps", response_type: "code", redirect_uri, state: "s1", login_hint: "omar.haddad", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  const target = new URL((await fetch(`${authorizeEndpoint}?${query}`, { redirect: "manual" })).headers.get("location")!);
  assert.equal(target.searchParams.get("state"), "s1");
  const exchange = () => fetch(`${server.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: "sailapps", redirect_uri, code: target.searchParams.get("code")!, code_verifier: verifier }) });
  const token = await (await exchange()).json();
  assert.ok(token.refresh_token);
  assert.equal((await exchange()).status, 400);
  const stranger = new URLSearchParams({ ...Object.fromEntries(query), redirect_uri: "https://evil.example/" });
  assert.equal((await fetch(`${authorizeEndpoint}?${stranger}`, { redirect: "manual" })).status, 400);
});

test("a CSV upload aggregates accounts", async () => {
  const source = server.emulator.store.collection("/sources").find((s) => s.name === "HR System")!;
  const row = server.emulator.store.collection("/accounts").find((a) => a.sourceId === source.id)!.attributes;
  const newcomer = { ...row, employeeId: "9001", firstName: "Nora", lastName: "Quist", displayName: "Nora Quist", email: "nora.quist@acme.example" };
  const form = new FormData();
  form.set("file", new Blob([`${Object.keys(newcomer).join(",")}\n${Object.values(newcomer).map((v) => `"${v}"`).join(",")}\n`]), "hr.csv");
  const response = await post(`/v2025/sources/${source.id}/load-accounts`, form);
  assert.ok(response.ok, await response.text());
  assert.ok(server.emulator.store.collection("/identities").find((i) => i.name === "Nora Quist"));
});

test("bad input is an error, not a crash", async () => {
  assert.equal((await post("/v2025/roles", "{nope", { "content-type": "application/json" })).status, 400);
  assert.equal((await post("/v2025/roles", "x", { "content-type": "multipart/form-data; boundary=b" })).status, 400);
  assert.equal((await fetch(`${server.url}/v2025/roles`)).status, 401);
});

test("reset brings the demo data back", async () => {
  const count = async () => Number((await fetch(`${server.url}/v2025/roles?limit=1&count=true`, { headers })).headers.get("x-total-count"));
  const owner = { type: "IDENTITY", id: server.emulator.adminId };
  assert.equal((await post("/v2025/roles", JSON.stringify({ name: "Temporary", owner }), { "content-type": "application/json" })).status, 201);
  assert.equal(await count(), 5);
  assert.equal((await fetch(`${server.url}/_emulator/reset`, { method: "POST" })).status, 200);
  assert.equal(await count(), 4);
});
