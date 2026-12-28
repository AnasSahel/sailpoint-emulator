import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Emulator } from "../src/emulator.ts";
import { bundledCompanies } from "../src/pack.ts";
import type { Json } from "../src/schema.ts";
import { listen, run, tenant } from "./helpers.ts";

const packs = fileURLToPath(new URL("../packs/", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const temporary = () => mkdtempSync(join(tmpdir(), "company-"));

/** The state without what differs on every start: the time, and the random IDs of events. */
function stable(state: Json): Json {
  const copy = JSON.parse(JSON.stringify(state), (_, v) => (typeof v === "string" && /^\d{4}-.*T.*Z$/.test(v) && v !== "2026-01-05T09:00:00.000Z" ? "<now>" : v));
  for (const event of copy.collections["/_events"]) event.id = event.trackingNumber = "<random>";
  return copy;
}

/** A company folder made of these files. */
function company(files: Record<string, Json>): string {
  const folder = temporary();
  mkdirSync(join(folder, "objects"));
  const all = { "pack.json": { format: 1, name: "Tiny", version: "1.0.0", org: "tiny" }, "people.csv": "alias,firstName,lastName\nana.lopez,Ana,Lopez\n", ...files };
  for (const [name, content] of Object.entries(all)) if (content !== undefined) writeFileSync(join(folder, name), typeof content === "string" ? content : JSON.stringify(content));
  return folder;
}

const source = (changes: Json = {}) => ({
  name: "App", type: "JDBC", connector: "jdbc-angularsc", connectionType: "direct", owner: "ana.lopez",
  accountSchema: { identityAttribute: "login", displayAttribute: "login", attributes: ["login", "email"] },
  entitlements: { attribute: "groups", type: "group", values: [{ name: "Admin", value: "ADM", description: "All" }] },
  ...changes,
});

test("Acme is what it was when it was still code", () => {
  // The fixture was recorded from the seed code, before Acme became a folder.
  const before = JSON.parse(readFileSync(new URL("fixtures/acme-state.json", import.meta.url), "utf8"));
  const { collections, values } = stable(new Emulator().store.snapshot());
  assert.equal(values["/_company"].name, "Acme");
  delete values["/_company"];
  assert.deepEqual({ collections, values }, before);
});

for (const name of bundledCompanies()) {
  test(`${name}: a reset brings back this company, whatever happened`, () => {
    const emulator = new Emulator({ company: name });
    const state = () => {
      const { collections, values } = stable(emulator.store.snapshot());
      return { values, collections: Object.fromEntries(Object.entries(collections as Record<string, unknown[]>).filter(([, items]) => items.length)) };
    };
    const before = state();
    for (const path of ["/identities", "/sources", "/roles", "/transforms", "/workflows"]) {
      const items = emulator.store.collection(path);
      for (const item of items.all()) items.update(item, { name: "changed", attributes: null });
      if (items.size) items.delete(items.all()[0]!);
    }
    assert.notDeepEqual(state(), before);
    emulator.reset();
    assert.deepEqual(state(), before);
  });
}

test("a folder outside the repository works, and two files are enough", () => {
  const t = tenant({ company: company({}) });
  assert.equal(t.emulator.config.org, "tiny");
  assert.equal(t.person("ana.lopez").emailAddress, "ana.lopez@tiny.example");
  assert.deepEqual(t.api("GET", "/v2025/roles"), []);
  assert.equal(tenant({ company: company({}), org: "other" }).person("ana.lopez").emailAddress, "ana.lopez@other.example");
});

test("a new column becomes an identity attribute that roles and accounts can use", () => {
  const folder = company({
    "people.csv": "alias,firstName,lastName,manager,costCenter\nana.lopez,Ana,Lopez,,A1\nbo.lind,Bo,Lind,ana.lopez,B2\n",
    "sources.json": { sources: [source({ accounts: { where: { costCenter: "B2" }, attributes: { login: "{costCenter}-{alias}", email: "{manager.email}" } } })] },
    "access.json": { accessProfiles: [{ name: "P", description: "p", owner: "ana.lopez", source: "App", entitlements: ["Admin"] }], roles: [{ name: "R", description: "r", owner: "ana.lopez", accessProfiles: ["P"], membership: [{ attribute: "costCenter", operation: "EQUALS", value: "B2" }] }] },
  });
  const t = tenant({ company: folder });
  assert.ok(t.api("GET", "/v2025/identity-attributes").some((a: { name: string }) => a.name === "costCenter"));
  const accounts = t.api("GET", "/v2025/accounts");
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0].attributes, { login: "B2-bo.lind", email: "ana.lopez@tiny.example", groups: ["ADM"] });
});

test("a mistake in a company stops the start and says where it is", () => {
  const people = (rows: string) => `alias,firstName,lastName,manager,state\n${rows}\n`;
  const grant = { person: "ana.lopez", entitlement: "Admin" };
  const cases: [Record<string, Json>, RegExp][] = [
    [{ "pack.json": undefined }, /pack\.json is missing/],
    [{ "pack.json": "{nope" }, /pack\.json: .*JSON/],
    [{ "pack.json": { format: 2 } }, /format must be 1/],
    [{ "pack.json": { format: 1, name: "Tiny", version: "1", org: "Has Spaces" } }, /org may only have/],
    [{ "people.csv": undefined }, /people\.csv is missing/],
    [{ "people.csv": "alias,firstName\na,A\n" }, /no column "lastName"/],
    [{ "people.csv": people("a,A,A,,\nb,B,B,j.doe,") }, /people\.csv, row 3: manager "j\.doe" does not exist/],
    [{ "people.csv": people("a,A,A,,\na,B,B,,") }, /row 3: alias "a" is taken/],
    [{ "people.csv": people("a,A,A,,asleep") }, /row 2: state "asleep" is not in lifecycle\.json/],
    [{ "source.json": {} }, /source\.json is not a file/],
    [{ "sources.json": { sources: [source({ colour: "red" })] } }, /sources\[0\]\.colour is not a known field/],
    [{ "sources.json": { sources: [source({ connectionType: "pigeon" })] } }, /connectionType must be one of: file, direct/],
    [{ "sources.json": { sources: [source({ owner: "nobody" })] } }, /source "App": there is no person "nobody"/],
    [{ "sources.json": { sources: [source({ accounts: { attributes: { login: "{shoeSize}" } } })] } }, /\{shoeSize\} does not stand for anything/],
    [{ "sources.json": { sources: [source(), source()] } }, /two sources called "App"/],
    [{ "sources.json": { sources: [source(), source({ name: "Other" })] }, "access.json": { grants: [grant] } }, /several sources have an entitlement "Admin". Write "App\/Admin"/],
    [{ "access.json": { grants: [grant] } }, /grants\[0\]: there is no entitlement "Admin"/],
    [{ "objects/rockets.json": [{ name: "x" }] }, /no collection "\/rockets"/],
    [{ "objects/roles.json": [{ name: "x" }] }, /these belong in access\.json/],
    [{ "objects/tags.json": [{ name: "${IDENTITY:nobody}" }] }, /there is no person "nobody"/],
    [{ "objects/sod-policies.json": [{ name: "x", state: "MAYBE" }] }, /does not fit SailPoint's API: .*MAYBE/],
  ];
  for (const [files, message] of cases) assert.throws(() => tenant({ company: company(files) }), message, JSON.stringify(files));
  assert.throws(() => tenant({ company: "nope" }), /no company "nope"\. Available: acme/);
  assert.throws(() => tenant({ company: "./nope" }), /There is no folder/);
});

test("a data file belongs to one company", () => {
  const dataFile = join(temporary(), "state.json");
  tenant({ dataFile }).emulator.store.flush();
  const saved = readFileSync(dataFile, "utf8");
  assert.throws(() => tenant({ dataFile, company: company({}) }), /holds the company "Acme", not "Tiny"/);
  assert.equal(readFileSync(dataFile, "utf8"), saved);
  // Files from before companies existed have no name in them.
  const { collections, values } = JSON.parse(saved);
  delete values["/_company"];
  writeFileSync(dataFile, JSON.stringify({ collections, values }));
  assert.ok(tenant({ dataFile }).person("omar.haddad"));
});

test("the server says which company runs, and an HTTP reset returns to it", async () => {
  const server = await listen({ company: company({}) });
  try {
    const people = () => server.emulator.store.collection("/identities");
    const ana = () => people().find((i) => i.alias === "ana.lopez");
    people().delete(ana()!);
    assert.equal((await fetch(`${server.url}/_emulator/reset`, { method: "POST" })).status, 200);
    assert.ok(ana());
    assert.deepEqual(await (await fetch(`${server.url}/_emulator/health`)).json(), { status: "ok", org: "tiny", company: { name: "Tiny", version: "1.0.0" } });
  } finally {
    server.close();
  }
});

test("the command line explains a bad company in one line, without a stack trace", async () => {
  const folder = temporary();
  cpSync(join(packs, "acme"), folder, { recursive: true });
  rmSync(join(folder, "people.csv"));
  const output = async (...args: string[]) => (await run(process.execPath, [cli, ...args]).then(() => assert.fail("it started"), (e: Error) => e.message)).split("\n").slice(1).join("\n").trim();
  assert.match(await output("--company", folder), /^The company in .* cannot be used\. people\.csv is missing\.$/);
  assert.match(await output("--empty", "--company", "acme"), /do not go together/);
});
