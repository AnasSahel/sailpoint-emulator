import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tenant } from "./helpers.ts";

const entitlementNames = (t: ReturnType<typeof tenant>, identityId: string): string[] =>
  t.api("GET", `/v2025/entitlements/identities/${identityId}/entitlements`).map((e: { objectRef: { name: string } }) => e.objectRef.name).sort();

test("one object is visible in every API version", () => {
  const t = tenant();
  const role = t.api("POST", "/v3/roles", { name: "Auditor", owner: { type: "IDENTITY", id: t.person("lena.fischer").id } });
  for (const path of ["/v3/roles", "/beta/roles", "/v2024/roles", "/v2025/roles", "/v2026/roles", "/roles/v1"]) assert.equal(t.api("GET", `${path}/${role.id}`).name, "Auditor", path);
  t.api("PATCH", `/roles/v1/${role.id}`, [{ op: "replace", path: "/description", value: "Reads everything" }]);
  assert.equal(t.api("GET", `/v3/roles/${role.id}`).description, "Reads everything");
  t.api("DELETE", `/beta/roles/${role.id}`);
  t.fails(404, "GET", `/v3/roles/${role.id}`);
});

test("lists filter, sort, page and count", () => {
  const t = tenant();
  const names = (query: string) => t.api("GET", `/v2025/roles?${query}`).map((r: { name: string }) => r.name);
  assert.deepEqual(names("sorters=-name&limit=2"), ["Sales Representative", "Finance Analyst"]);
  assert.deepEqual(names("sorters=name&offset=1&limit=1"), ["Engineer"]);
  assert.deepEqual(names('filters=name sw "E"&sorters=name'), ["Employee", "Engineer"]);
  assert.equal(t.raw("GET", "/v2025/roles?limit=1&count=true").headers["X-Total-Count"], "4");
  t.fails(400, "GET", "/v2025/roles?limit=100000");
  t.fails(400, "GET", "/v2025/roles?filters=name zz");
});

test("bad requests get SailPoint's errors", () => {
  const t = tenant();
  assert.match(t.fails(400, "POST", "/v3/roles", { description: "no name" }), /name/);
  t.fails(404, "GET", "/v3/nothing-here");
  t.fails(405, "DELETE", "/v3/roles");
  const missing = t.raw("GET", "/v3/roles/nope");
  assert.equal(missing.status, 404);
  assert.ok(missing.body.detailCode && missing.body.trackingId !== undefined && missing.body.messages.length);
});

test("tokens: scopes, wrong secrets and created credentials", () => {
  const t = tenant();
  const pat = t.api("POST", "/v2025/personal-access-tokens", { name: "read only", scope: ["idn:role-unchecked:read"] });
  assert.equal(t.api("GET", "/v2025/personal-access-tokens").find((p: { id: string }) => p.id === pat.id).secret, undefined);
  assert.throws(() => t.as(pat.id, "wrong"), /Client authentication failed/);
  t.as(pat.id, pat.secret);
  t.api("GET", "/v2025/roles");
  t.fails(403, "GET", "/v2025/transforms");
});

test("an approved access request provisions the access, and a revoke removes it", () => {
  const t = tenant();
  const [person, profile] = [t.person("omar.haddad"), t.named("/access-profiles", "CRM User")];
  const item = [{ type: "ACCESS_PROFILE", id: profile.id, comment: "Demo" }];
  const { newRequests } = t.api("POST", "/v2025/access-requests", { requestedFor: [person.id], requestedItems: item });
  assert.equal(newRequests.length, 1);
  assert.ok(!entitlementNames(t, person.id).includes("Sales User"));

  // Asking again does not make a second request.
  assert.equal(t.api("POST", "/v2025/access-requests", { requestedFor: [person.id], requestedItems: item }).existingRequests.length, 1);

  const [approval] = t.api("GET", "/v2025/access-request-approvals/pending");
  assert.equal(approval.owner.name, "Grace Kim");
  t.api("POST", `/v2025/access-request-approvals/${approval.id}/approve`, { comment: "ok" });
  assert.equal(t.api("GET", `/v2025/access-request-status?requested-for=${person.id}`)[0].state, "REQUEST_COMPLETED");
  assert.ok(entitlementNames(t, person.id).includes("Sales User"));
  assert.ok(t.api("GET", `/v2025/accounts?filters=identityId eq "${person.id}"`).some((a: { sourceName: string }) => a.sourceName === "Salesforce"));

  t.api("POST", "/v2025/access-requests", { requestType: "REVOKE_ACCESS", requestedFor: [person.id], requestedItems: item });
  assert.ok(!entitlementNames(t, person.id).includes("Sales User"));
});

test("a rejected or cancelled request changes nothing", () => {
  const t = tenant();
  const person = t.person("omar.haddad");
  const ask = (name: string) => t.api("POST", "/v2025/access-requests", { requestedFor: [person.id], requestedItems: [{ type: "ACCESS_PROFILE", id: t.named("/access-profiles", name).id }] });
  const before = entitlementNames(t, person.id);
  ask("CRM User");
  const [approval] = t.api("GET", "/v2025/access-request-approvals/pending");
  t.api("POST", `/v2025/access-request-approvals/${approval.id}/reject`, { comment: "no" });
  const id = ask("Payment Approval").newRequests[0].accessRequestIds[0];
  t.api("POST", "/v2025/access-requests/cancel", { accountActivityId: id, comment: "changed my mind" });
  assert.deepEqual(t.api("GET", "/v2025/access-request-status").map((r: { state: string }) => r.state).sort(), ["CANCELLED", "REJECTED"]);
  assert.deepEqual(entitlementNames(t, person.id), before);
});

test("a leaver loses access and accounts", () => {
  const t = tenant();
  const person = t.person("david.okafor");
  assert.ok(entitlementNames(t, person.id).includes("Production Admins"));
  const leaver = t.api("GET", `/v2025/identity-profiles/${t.named("/identity-profiles", "Employees").id}/lifecycle-states`).at(-1);
  t.api("POST", `/v2025/identities/${person.id}/set-lifecycle-state`, { lifecycleStateId: leaver.id });
  assert.ok(!entitlementNames(t, person.id).includes("Production Admins"));
  const accounts = t.api("GET", `/v2025/accounts?filters=identityId eq "${person.id}"`);
  assert.ok(accounts.filter((a: { authoritative: boolean }) => !a.authoritative).every((a: { disabled: boolean }) => a.disabled));
});

test("a manager campaign runs from creation to the revocation", () => {
  const t = tenant();
  const campaign = t.api("POST", "/v2025/campaigns", { name: "Q1", description: "Quarterly", type: "MANAGER" });
  assert.equal(campaign.status, "STAGED");
  t.api("POST", `/v2025/campaigns/${campaign.id}/activate`, {});
  const reviewer = t.person("omar.haddad");
  const [certification] = t.api("GET", `/v2025/certifications?reviewer-identity=${reviewer.id}`);
  const items = t.api("GET", `/v2025/certifications/${certification.id}/access-review-items`);
  assert.equal(items.length, certification.decisionsTotal);
  t.fails(400, "POST", `/v2025/certifications/${certification.id}/sign-off`);

  const target = items.find((i: any) => i.accessSummary.access.name === "Production Access" || i.accessSummary.access.name === "Production Admins");
  t.api("POST", `/v2025/certifications/${certification.id}/decide`, items.map((i: any) => ({ id: i.id, decision: i.identitySummary.id === target.identitySummary.id && /^Production/.test(i.accessSummary.access.name) ? "REVOKE" : "APPROVE" })));
  assert.equal(t.api("POST", `/v2025/certifications/${certification.id}/sign-off`).phase, "SIGNED");
  assert.ok(!entitlementNames(t, target.identitySummary.id).includes("Production Admins"));
  t.api("POST", `/v2025/campaigns/${campaign.id}/complete`, {});
  assert.equal(t.api("GET", `/v2025/campaigns/${campaign.id}`).status, "COMPLETED");
});

test("search understands SailPoint's query language", () => {
  const t = tenant();
  const count = (index: string, query: string) => Number(t.raw("POST", "/v2025/search/count", { indices: [index], query: { query } }).headers["X-Total-Count"]);
  assert.equal(count("identities", "*"), 21);
  const engineers = count("identities", "attributes.department:Engineering");
  assert.ok(engineers > 1);
  assert.equal(count("identities", "attributes.department:Engineering AND NOT attributes.department:Engineering"), 0);
  assert.equal(count("identities", 'displayName:"Omar Haddad"'), 1);
  assert.ok(count("identities", '@accounts(source.name:"Active Directory" AND disabled:true)') >= 2);
  assert.ok(count("identities", "accountCount:>=3") >= 1);
  assert.equal(count("roles", "name:Eng*"), 1);
  const page = (searchAfter?: string[]) => t.api("POST", "/v2025/search?limit=8", { indices: ["identities"], query: { query: "*" }, sort: ["id"], searchAfter }).map((d: { id: string }) => d.id);
  const seen: string[] = page();
  for (let next = seen; next.length === 8; seen.push(...next)) next = page([seen.at(-1)!]);
  assert.equal(new Set(seen).size, 21);
  t.fails(400, "POST", "/v2025/search", { indices: ["nonsense"], query: { query: "*" } });
});

test("transforms run in the identity preview, and bad ones are refused", () => {
  const t = tenant();
  assert.match(t.fails(400, "POST", "/v2025/transforms", { name: "x", type: "nope", attributes: {} }), /nope/);
  t.api("POST", "/v2025/transforms", { name: "Initials", type: "concat", attributes: { values: [{ type: "substring", attributes: { input: { type: "identityAttribute", attributes: { name: "firstname" } }, begin: 0, end: 1 } }, "-", { type: "upper", attributes: { input: { type: "identityAttribute", attributes: { name: "lastname" } } } }] } });
  const { previewAttributes } = t.api("POST", "/v2025/identity-profiles/identity-preview", {
    identityId: t.person("omar.haddad").id,
    identityAttributeConfig: { enabled: true, attributeTransforms: [{ identityAttributeName: "initials", transformDefinition: { type: "reference", attributes: { id: "Initials" } } }] },
  });
  assert.equal(previewAttributes.find((a: { name: string }) => a.name === "initials").value, "O-HADDAD");
  t.fails(400, "DELETE", `/v2025/transforms/${t.named("/transforms", "ToUpper").id}`);
});

test("workflows follow their branches", () => {
  const t = tenant();
  const w = t.api("POST", "/v2025/workflows", {
    name: "Branch", owner: { type: "IDENTITY", id: t.person("omar.haddad").id }, trigger: { type: "EXTERNAL", attributes: {} },
    definition: { start: "Check", steps: { Check: { type: "choice", actionId: "sp:compare-strings", choiceList: [{ comparator: "StringEquals", nextStep: "ok", "variableA.$": "$.trigger.kind", variableB: "good" }], defaultStep: "bad" }, ok: { type: "success" }, bad: { type: "failure", failureName: "Bad kind" } } },
  });
  const status = (kind: string) => {
    const { workflowExecutionId } = t.api("POST", `/v2025/workflows/execute/external/${w.id}`, { input: { kind } });
    return [t.api("GET", `/v2025/workflow-executions/${workflowExecutionId}`)].flat()[0].status;
  };
  assert.equal(status("good"), "Completed");
  assert.equal(status("other"), "Failed");
  assert.equal(t.api("GET", `/v2025/workflows/${w.id}/executions`).length, 2);
});

test("an access profile in use cannot be deleted", () => {
  const t = tenant();
  assert.match(t.fails(400, "DELETE", `/v2025/access-profiles/${t.named("/access-profiles", "CRM User").id}`), /Sales Representative/);
});

test("sp-config moves objects to another tenant", () => {
  const [from, to] = [tenant(), tenant({ empty: true })];
  const job = from.api("POST", "/v2025/sp-config/export", { includeTypes: ["TRANSFORM", "RULE"] });
  const bundle = from.api("GET", `/v2025/sp-config/export/${job.jobId}/download`);
  const { jobId } = to.api("POST", "/v2025/sp-config/import", { data: JSON.stringify(bundle) });
  assert.equal(to.api("GET", `/v2025/sp-config/import/${jobId}/download`).results.RULE.importedObjects.length, 1);
  assert.ok(to.named("/rules", "Generate Username"));
});

test("state survives a restart when a data file is set", () => {
  const dataFile = join(mkdtempSync(join(tmpdir(), "emulator-")), "state.json");
  const first = tenant({ dataFile });
  first.api("POST", "/tags/v1", { name: "kept" });
  first.emulator.store.flush();
  assert.ok(tenant({ dataFile }).named("/tags", "KEPT"));
});

test("the optional limits work", () => {
  const limited = tenant({ rateLimit: 2 });
  limited.api("GET", "/v3/roles");
  limited.api("GET", "/v3/roles");
  assert.equal(limited.raw("GET", "/v3/roles").status, 429);
  assert.match(tenant({ enforceExperimental: true }).fails(400, "GET", "/accounts/v2"), /Experimental/);
});
