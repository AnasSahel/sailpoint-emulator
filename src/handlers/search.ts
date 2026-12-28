import type { Context, Handlers } from "../context.ts";
import type { Emulator } from "../emulator.ts";
import { badRequest, notFound } from "../errors.ts";
import { sortBy } from "../filter.ts";
import { accessProfilesOf, accountsOf, entitlementsOf, identityState, rolesOf } from "../model.ts";
import { type Matcher, aggregate, searchMatcher } from "../search.ts";
import type { Obj } from "../store.ts";
import { Reply } from "../context.ts";

const TYPES: Record<string, string> = {
  identities: "identity", accessprofiles: "accessprofile", entitlements: "entitlement", roles: "role", events: "event", accountactivities: "accountactivity", workflowsummaries: "workflowsummary", workflowexecutions: "workflowexecution",
};

const named = (x: Obj | null | undefined) => (x ? { id: x.id, name: x.name } : null);
const owner = (x: Obj | null | undefined) => (x ? { type: "IDENTITY", id: x.id, name: x.name } : null);

function identityDoc(emulator: Emulator, i: Obj): Obj {
  const { store } = emulator;
  const accounts = accountsOf(store, i.id);
  const roles = rolesOf(store, i).map((r) => r.role);
  const profiles = accessProfilesOf(store, i);
  const entitlements = entitlementsOf(store, i.id);
  const authoritative = accounts.find((a) => a.authoritative);
  const profile = authoritative && store.collection("/identity-profiles").find((p) => p.authoritativeSource?.id === authoritative.sourceId);
  const manager = i.managerRef && store.collection("/identities").get(i.managerRef.id);
  const owns = (path: string) => store.collection(path).all().filter((x) => x.owner?.id === i.id).map((x) => named(x));
  const access = [
    ...roles.map((r) => ({ id: r.id, name: r.name, displayName: r.name, type: "ROLE", description: r.description, owner: owner(r.owner), disabled: !r.enabled, revocable: true })),
    ...profiles.map((p) => ({ id: p.id, name: p.name, displayName: p.name, type: "ACCESS_PROFILE", description: p.description, source: named(p.source), owner: owner(p.owner), revocable: true })),
    ...entitlements.map((e) => ({ id: e.id, name: e.name, displayName: e.name, type: "ENTITLEMENT", description: e.description, source: named(e.source), privileged: Boolean(e.privileged), attribute: e.attribute, value: e.value, standalone: false })),
  ];
  return {
    id: i.id, name: i.alias, firstName: i.attributes.firstname, lastName: i.attributes.lastname, displayName: i.name, email: i.emailAddress, created: i.created, modified: i.modified, synced: i.modified, inactive: identityState(i) !== "ACTIVE", protected: Boolean(i.isProtected), status: i.identityStatus,
    employeeNumber: i.attributes.identificationNumber ?? null, manager: manager ? { id: manager.id, name: manager.alias, displayName: manager.name } : null, isManager: i.isManager, identityProfile: named(profile), source: authoritative ? { id: authoritative.sourceId, name: authoritative.sourceName } : null, attributes: i.attributes, disabled: i.identityStatus === "DISABLED", locked: false,
    accounts: accounts.map((a) => ({ id: a.id, name: a.name, accountId: a.nativeIdentity, source: { id: a.sourceId, name: a.sourceName, type: store.collection("/sources").get(a.sourceId)?.type ?? "" }, disabled: a.disabled, locked: a.locked, privileged: false, manuallyCorrelated: a.manuallyCorrelated, passwordLastSet: null, entitlementAttributes: Object.fromEntries(entitlements.filter((e) => e.source.id === a.sourceId).map((e) => [e.attribute, a.attributes[e.attribute]])), created: a.created })),
    accountCount: accounts.length, apps: [], appCount: 0, access, accessCount: access.length, accessProfileCount: profiles.length, entitlementCount: entitlements.length, roleCount: roles.length, tags: tagsOf(emulator, i.id),
    owns: { sources: owns("/sources"), entitlements: owns("/entitlements"), accessProfiles: owns("/access-profiles"), roles: owns("/roles"), apps: [], governanceGroups: owns("/workgroups"), fallbackApprover: false },
  };
}

function tagsOf(emulator: Emulator, id: string): string[] {
  return emulator.store.collection("/tagged-objects").find((t) => t.objectRef?.id === id)?.tags ?? [];
}

/** Builds the search documents of one index from the current state. */
export function documents(emulator: Emulator, index: string): Obj[] {
  const { store, config } = emulator;
  const all = (path: string) => store.collection(path).all();
  const base = (x: Obj) => ({ id: x.id, name: x.name, description: x.description ?? "", created: x.created, modified: x.modified, synced: x.modified, owner: owner(x.owner), tags: tagsOf(emulator, x.id) });
  const common = (x: Obj) => ({ ...base(x), enabled: x.enabled ?? true, requestable: Boolean(x.requestable), requestCommentsRequired: Boolean(x.accessRequestConfig?.commentsRequired), segments: [], segmentCount: 0 });
  const entitlements = (refs: Obj[] | null) => (refs ?? []).flatMap((r) => store.collection("/entitlements").get(r.id) ?? []).map((e) => ({ id: e.id, name: e.name, description: e.description ?? "", attribute: e.attribute, value: e.value, schema: e.sourceSchemaObjectType, privileged: Boolean(e.privileged) }));
  const build: Record<string, () => Obj[]> = {
    identities: () => all("/identities").map((i) => identityDoc(emulator, i)),
    accessprofiles: () => all("/access-profiles").map((p) => ({ ...common(p), source: named(p.source), entitlements: entitlements(p.entitlements), entitlementCount: p.entitlements?.length ?? 0, apps: [] })),
    roles: () => all("/roles").map((r) => ({ ...common(r), accessProfiles: (r.accessProfiles ?? []).map(named), accessProfileCount: r.accessProfiles?.length ?? 0, entitlements: entitlements(r.entitlements), entitlementCount: r.entitlements?.length ?? 0, dimensional: false })),
    entitlements: () => all("/entitlements").map((e) => ({ ...base(e), displayName: e.name, attribute: e.attribute, value: e.value, sourceSchemaObjectType: e.sourceSchemaObjectType, schema: e.sourceSchemaObjectType, privileged: Boolean(e.privileged), cloudGoverned: Boolean(e.cloudGoverned), requestable: Boolean(e.requestable), source: named(e.source), identityCount: all("/accounts").filter((a) => a.identityId && a.sourceId === e.source.id && ([] as string[]).concat(a.attributes[e.attribute] ?? []).includes(e.value)).length, containsDataAccess: "false" })),
    events: () => all("/_events"),
    accountactivities: () => all("/account-activities").map((a) => {
      const person = (s: Obj | null) => (s ? { id: s.id, name: s.name, type: "Identity" } : null);
      return { id: a.id, action: a.type, created: a.created, modified: a.modified, synced: a.modified, stage: "Completed", status: "Complete", trackingNumber: a.id, requester: person(a.requesterIdentitySummary), recipient: person(a.targetIdentitySummary), sources: [...new Set(a.items.map((i: Obj) => store.collection("/sources").get(i.sourceId)?.name).filter(Boolean))].join(", "), warnings: [], errors: [], approvals: [], originalRequests: [], expansionItems: [], accountRequests: a.items.filter((i: Obj) => i.sourceId).map((i: Obj) => ({ accountId: i.nativeIdentity ?? "", op: i.operation, attributeRequests: i.attribute ? [{ op: i.operation, name: i.attribute, value: i.value }] : [], result: { status: "committed" }, provisioningTarget: named(store.collection("/sources").get(i.sourceId)), source: named(store.collection("/sources").get(i.sourceId)) })) };
    }),
    workflowsummaries: () => all("/workflows").map((w) => ({ id: w.id, name: w.name, description: w.description ?? "", enabled: w.enabled, created: w.created, modified: w.modified, synced: w.modified, owner: owner(w.owner), executionCount: w.executionCount, failureCount: w.failureCount })),
    workflowexecutions: () => all("/workflow-executions").map((e) => ({ id: e.id, workflowId: e.workflowId, status: e.status, startTime: e.startTime, closeTime: e.closeTime })),
  };
  if (!build[index]) throw badRequest(`The emulator has no search index "${index}". It has: ${Object.keys(build).join(", ")}.`);
  const type = TYPES[index]!;
  return build[index]().map((doc) => ({ ...doc, ...(index !== "events" && { type }), _type: type, _version: "v7", pod: config.pod, org: config.org }));
}

function find(ctx: Context): Obj[] {
  const body = ctx.body ?? {};
  const indices: string[] = body.indices?.length ? body.indices : Object.keys(TYPES);
  if (indices.includes("*")) indices.splice(0, indices.length, ...Object.keys(TYPES));
  const matches: Matcher = searchMatcher(body, ctx.store.clock.time);
  return indices.flatMap((index) => documents(ctx.emulator, index).filter(matches));
}

/** Applies `sort`, `searchAfter`, paging and the field filter. */
function present(ctx: Context, docs: Obj[]): Obj[] {
  const body = ctx.body ?? {};
  const sort: string[] = body.sort?.length ? body.sort : ["id"];
  let out = sortBy(docs, sort, ctx.emulator.lookup);
  if (body.searchAfter?.length) {
    if (body.searchAfter.length !== sort.length) throw badRequest("searchAfter needs one value for each sort field.");
    const last = Object.fromEntries(sort.map((s, i) => [s.replace(/^[-+]/, ""), body.searchAfter[i]]));
    // Everything that sorts strictly after the last seen values.
    out = out.filter((doc) => {
      const [first] = sortBy([doc, last], sort, (item, path) => (item === last ? last[path] : ctx.emulator.lookup(item, path)));
      return first === last && sort.some((s) => String(ctx.emulator.lookup(doc, s.replace(/^[-+]/, ""))) !== String(last[s.replace(/^[-+]/, "")]));
    });
  }
  const page = ctx.slice(out);
  const { includes, excludes } = body.queryResultFilter ?? {};
  const nested = body.includeNested === false;
  return page.map((doc) => {
    let result = doc;
    if (includes?.length) result = { ...pick(doc, includes), _type: doc._type, _version: doc._version, type: doc.type, pod: doc.pod, org: doc.org, id: doc.id };
    for (const path of excludes ?? []) result = omit(result, path.split("."));
    if (nested) for (const key of ["access", "accounts", "entitlements", "accessProfiles", "apps", "owns"]) result = omit(result, [key]);
    return result;
  });
}

function pick(doc: Obj, paths: string[]): Obj {
  const out: Obj = {};
  for (const path of paths) {
    const [head, ...rest] = path.split(".") as [string, ...string[]];
    const value = doc[head];
    if (value === undefined) continue;
    if (!rest.length) out[head] = value;
    else if (Array.isArray(value)) out[head] = value.map((v, i) => ({ ...out[head]?.[i], ...pick(v, [rest.join(".")]) }));
    else if (value) out[head] = { ...out[head], ...pick(value, [rest.join(".")]) };
  }
  return out;
}

function omit(doc: Obj, [head, ...rest]: string[]): Obj {
  if (head === undefined || doc?.[head] === undefined) return doc;
  const { [head]: value, ...others } = doc;
  if (!rest.length) return others;
  return { ...others, [head]: Array.isArray(value) ? value.map((v) => omit(v, rest)) : omit(value, rest) };
}

export const searchHandlers: Handlers = {
  "POST /search": (ctx) => present(ctx, find(ctx)),
  "POST /search/count": (ctx) => new Reply(undefined, { status: 204, headers: { "X-Total-Count": String(find(ctx).length) } }),
  "POST /search/aggregate": (ctx) => {
    const docs = find(ctx);
    if (ctx.query.get("count") === "true") ctx.headers["X-Total-Count"] = String(docs.length);
    return { aggregations: aggregate(ctx.body, docs, ctx.store.clock.time), hits: present(ctx, docs) };
  },
  "GET /search/{}/{}": (ctx) => {
    const [index, id] = ctx.params as [string, string];
    const doc = documents(ctx.emulator, index).find((d) => d.id === id);
    if (!doc) throw notFound(index, id);
    return doc;
  },
};
