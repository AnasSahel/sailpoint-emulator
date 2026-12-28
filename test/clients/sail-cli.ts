import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { listen, run } from "../helpers.ts";

/** Needs the sail CLI on the PATH, or its path in SAIL. */
let server: Awaited<ReturnType<typeof listen>>;
const home = mkdtempSync(join(tmpdir(), "sail-"));
const sail = (...args: string[]) => run(process.env.SAIL ?? "sail", args, { cwd: home, env: { ...server.env, HOME: home } });
const idOf = (path: string, name: string): string => {
  const found = server.emulator.store.collection(path).find((x) => x.name === name || x.alias === name);
  assert.ok(found, `no ${name} in ${path}`);
  return found.id;
};
const file = (name: string, content: string | Buffer) => {
  writeFileSync(join(home, name), content);
  return name;
};
const saved = (folder: string) => readdirSync(join(home, folder)).map((f) => JSON.parse(readFileSync(join(home, folder, f), "utf8")));

before(async () => {
  server = await listen();
});
after(() => server.close());

test("lists", async () => {
  assert.match(await sail("whoami"), /SAIL_BASE_URL/);
  assert.match(await sail("transform", "list"), /ToUpper/);
  assert.match(await sail("workflow", "list"), /New joiner email/);
  assert.match(await sail("cluster", "list"), /Acme VA Cluster/);
  assert.match(await sail("va", "list"), /Acme VA Cluster/);
  assert.match(await sail("rule", "list"), /Generate Username/);
  assert.match(await sail("connectors", "instances", "list"), /HR System/);
});

test("transforms: create, preview, download, delete", async () => {
  const path = file("transform.json", JSON.stringify({ name: "Shout", type: "upper", attributes: { input: { type: "identityAttribute", attributes: { name: "department" } } } }));
  await sail("transform", "create", "-f", path);
  await sail("transform", "download", "-d", "transforms");
  assert.ok(saved("transforms").some((t) => t.name === "Shout"));
  await sail("transform", "delete", idOf("/transforms", "Shout"));
  assert.match(await sail("transform", "preview", "-f", path, "--profile", idOf("/identity-profiles", "Employees"), "--identity", idOf("/identities", "omar.haddad")), /ENGINEERING/);
});

test("search and raw API calls", async () => {
  await sail("search", "query", "attributes.department:Engineering", "--indices", "identities", "-f", "found");
  assert.ok(saved("found")[0].length > 1);
  assert.match(await sail("api", "get", "/v2025/roles?limit=1"), /200 OK/);
});

test("configuration export and import", async () => {
  await sail("spconfig", "export", "-i", "TRANSFORM", "-i", "SOURCE", "--wait", "-f", "exported");
  const [name] = readdirSync(join(home, "exported"));
  await sail("spconfig", "import", "-f", join("exported", name!), "--wait", "-p", "imported");
  assert.equal(saved("imported")[0].results.SOURCE.importedObjects.length, 4);
});

test("an export that takes time is waited for", async () => {
  const usual = server;
  server = await listen({ jobSeconds: 3 });
  try {
    // sail asks again every 5 seconds.
    assert.match(await sail("spconfig", "export", "-i", "TRANSFORM", "--wait", "-f", "slow"), /IN_PROGRESS.*checking again/);
    assert.ok(saved("slow")[0].objects.length > 0);
  } finally {
    server.close();
    server = usual;
  }
});

test("SaaS connectors", async () => {
  await sail("connectors", "create", "demo");
  const id = idOf("/platform-connectors", "demo");
  // An empty zip archive.
  const zip = file("connector.zip", Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(18)]));
  await sail("connectors", "upload", "-c", id, "-f", zip);
  await sail("connectors", "tags", "create", "-c", id, "-n", "prod", "-v", "1");
  assert.match(await sail("connectors", "list"), /demo.*latest, prod/);
  await sail("connectors", "delete", "-c", id);
});
