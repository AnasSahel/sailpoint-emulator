import assert from "node:assert/strict";
import { test } from "node:test";
import { tenant } from "./helpers.ts";

/** The second company. It exists to prove that a company needs no code, so it differs from Acme where it can. */
const clinic = () => tenant({ company: "harbor-clinic" });
const access = (t: ReturnType<typeof tenant>, alias: string): string[] =>
  t.api("GET", `/v2025/entitlements/identities/${t.person(alias).id}/entitlements`).map((e: { objectRef: { name: string } }) => e.objectRef.name).sort();

test("people come from two HR sources, each with its own identity profile", () => {
  const t = clinic();
  assert.equal(t.emulator.config.org, "harbor-clinic");
  const profiles = t.api("GET", "/v2025/identity-profiles?sorters=name");
  assert.deepEqual(profiles.map((p: any) => [p.name, p.authoritativeSource.name, p.identityCount]), [["Clinic Staff", "Staff HR", 9], ["Contractors", "Contractor Registry", 3]]);
  const states = profiles.flatMap((p: any) => t.api("GET", `/v2025/identity-profiles/${p.id}/lifecycle-states`).map((s: any) => s.id));
  assert.equal(new Set(states).size, 6);
});

test("roles follow department, ward and employment", () => {
  const t = clinic();
  assert.ok(access(t, "jonas.berg").includes("Break Glass"));
  assert.ok(!access(t, "tom.walsh").includes("Break Glass"), "a contractor");
  assert.ok(!access(t, "leila.haddadi").includes("Break Glass"), "another ward");
  assert.deepEqual(access(t, "kofi.mensah"), ["Clinic Network", "Read Records", "Write Records"]);
  assert.deepEqual(access(t, "viktor.sand"), []);
});

test("search finds the person who can prescribe and dispense", () => {
  const t = clinic();
  const [policy] = t.api("GET", "/v2025/sod-policies");
  const found = t.api("POST", "/v2025/search", { indices: ["identities"], query: { query: policy.policyQuery } });
  assert.deepEqual(found.map((i: { displayName: string }) => i.displayName), ["Leila Haddadi"]);
});

test("a contractor who leaves loses everything", () => {
  const t = clinic();
  const iris = t.person("iris.dekker");
  const ended = t.api("GET", `/v2025/identity-profiles/${t.named("/identity-profiles", "Contractors").id}/lifecycle-states`).at(-1);
  t.api("POST", `/v2025/identities/${iris.id}/set-lifecycle-state`, { lifecycleStateId: ended.id });
  assert.deepEqual(access(t, "iris.dekker"), []);
});
