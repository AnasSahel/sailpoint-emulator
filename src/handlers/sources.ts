import { type Context, type Handlers, Reply, type Upload } from "../context.ts";
import { parseCsv, toCsv } from "../csv.ts";
import type { Emulator } from "../emulator.ts";
import { badRequest, conflict, notFound, unsupported } from "../errors.ts";
import { hasConnection } from "../incidents.ts";
import type { JobKind } from "../jobs.ts";
import { accountsOf, activity, correlate, entitlementsOfAccount, identityOf, newAccount, ref, reportTask, setAccountDisabled, startTask, task } from "../model.ts";
import { applyPatch } from "../patch.ts";
import { type Obj, type Store, hexId } from "../store.ts";

const source = (ctx: Context, index = 0) => ctx.item("/sources", index);
const firstFile = (ctx: Context): Upload | undefined => Object.values(ctx.files)[0];
const accountSchema = (store: Store, s: Obj) => store.collection(`/sources/${s.id}/schemas`).find((x) => x.name === "account");

function createSource(ctx: Context): Obj {
  const { name } = ctx.body;
  if (ctx.collection("/sources").find((s) => s.name === name)) throw badRequest(`A source named "${name}" already exists.`);
  const id = hexId();
  const isFile = /delimited/i.test(ctx.body.connector ?? "") || ctx.query.get("provisionAsCsv") === "true";
  const schema: Obj = {
    id: hexId(), name: "account", nativeObjectType: "User", identityAttribute: "id", displayAttribute: "name", hierarchyAttribute: null, includePermissions: false, features: [], configuration: {}, created: ctx.now(), modified: ctx.now(),
    attributes: ["id", "name", "givenName", "familyName", "e-mail"].map((a) => ({ name: a, nativeName: null, type: "STRING", schema: null, description: "", isMulti: false, isEntitlement: false, isGroup: false, isManaged: false })),
  };
  ctx.collection(`/sources/${id}/schemas`).put(schema);
  const created = ctx.emulator.generic.create(ctx, "/sources", {
    id, type: isFile ? "DelimitedFile" : (ctx.body.type ?? ctx.body.connector), connectionType: isFile ? "file" : "direct", connectorName: ctx.body.connectorName ?? ctx.body.connector, connectorId: ctx.body.connector, connectorImplementationId: ctx.body.connector,
    features: ctx.body.features ?? [], authoritative: ctx.body.authoritative ?? false, healthy: true, status: "SOURCE_STATE_HEALTHY", since: ctx.now(), deleteThreshold: ctx.body.deleteThreshold ?? 10,
    schemas: ctx.body.schemas ?? [ref(schema, "CONNECTOR_SCHEMA")], connectorAttributes: ctx.body.connectorAttributes ?? {},
  });
  ctx.emulator.incidents.sourcesChanged();
  return created;
}

function deleteSource(ctx: Context): Obj {
  const s = source(ctx);
  const users = [
    ...ctx.collection("/access-profiles").all().filter((p) => p.source?.id === s.id),
    ...ctx.collection("/identity-profiles").all().filter((p) => p.authoritativeSource?.id === s.id),
  ];
  if (users.length) throw conflict(`The source "${s.name}" is in use by: ${users.map((u) => u.name).join(", ")}.`);
  for (const path of ["/accounts", "/entitlements"]) {
    for (const item of ctx.collection(path).all()) if ((item.sourceId ?? item.source?.id) === s.id) ctx.collection(path).delete(item);
  }
  ctx.collection("/sources").delete(s);
  ctx.store.dropUnder(`/sources/${s.id}/`);
  return { type: "TASK_RESULT", id: task(ctx.emulator, "Delete Source", s).id, name: null };
}

/** Finds the identity for an aggregated account with the source's correlation settings. */
function matchIdentity(store: Store, s: Obj, attributes: Obj): Obj | undefined {
  const rules = (store.value(`/sources/${s.id}/correlation-config`)?.attributeAssignments ?? []) as Obj[];
  const identities = store.collection("/identities");
  for (const { property, value } of rules) {
    const wanted = String(attributes[value] ?? "").toLowerCase();
    const found = wanted && identities.find((i) => String(i.attributes[property] ?? i[property] ?? "").toLowerCase() === wanted);
    if (found) return found;
  }
  return undefined;
}

/** An authoritative source creates an identity for each account that matches nobody. */
function createIdentity(store: Store, native: string, attributes: Obj): Obj {
  const pick = (...names: string[]) => names.map((n) => attributes[n]).find(Boolean) ?? "";
  const [firstname, lastname] = [pick("firstName", "givenName", "firstname"), pick("lastName", "familyName", "sn", "lastname")];
  const name = pick("displayName", "name") || `${firstname} ${lastname}`.trim() || native;
  const email = pick("email", "mail", "e-mail");
  const alias = pick("username", "login", "alias") || email.split("@")[0] || native;
  const at = store.now();
  return store.collection("/identities").put({
    id: hexId(), name, created: at, modified: at, alias, emailAddress: email || null, processingState: null, identityStatus: "UNREGISTERED", managerRef: null, isManager: false, lastRefresh: at,
    attributes: { uid: alias, firstname, lastname, displayName: name, email, department: attributes.department, title: attributes.title, identificationNumber: native, cloudLifecycleState: "active" },
    lifecycleState: { stateName: "active", manuallyUpdated: false }, isProtected: false, processingDetails: null, _state: "ACTIVE", _grants: {},
  });
}

const accountsIn = (store: Store, s: Obj) => store.collection("/accounts").all().filter((a) => a.sourceId === s.id);
const accountKey = (store: Store, s: Obj): string => accountSchema(store, s)?.identityAttribute ?? "id";

/** Creates or updates an account for each row. */
function loadAccounts(store: Store, s: Obj, rows: Record<string, string>[]): { created: number; updated: number } {
  const accounts = store.collection("/accounts");
  const schema = accountSchema(store, s);
  const key = accountKey(store, s);
  const multi = new Set<string>((schema?.attributes ?? []).filter((a: Obj) => a.isMulti).map((a: Obj) => a.name));
  const known = new Map(accountsIn(store, s).map((a) => [a.nativeIdentity, a]));
  const seen = new Set<string>();
  let [created, updated] = [0, 0];
  for (const row of rows) {
    const native = row[key]!;
    if (!native) continue;
    const attributes: Obj = {};
    const account = known.get(native);
    for (const [name, value] of Object.entries(row)) attributes[name] = multi.has(name) ? value.split(/[|;]/).filter(Boolean) : value;
    // Rows that repeat an account add values to its multi-valued attributes.
    if (account && seen.has(native)) for (const name of multi) attributes[name] = [...new Set([...(account.attributes[name] ?? []), ...(attributes[name] ?? [])])];
    if (account) {
      accounts.update(account, { attributes });
      if (!seen.has(native)) updated++;
    } else {
      const identity = matchIdentity(store, s, attributes) ?? (s.authoritative ? createIdentity(store, native, attributes) : undefined);
      const fresh = newAccount(store, s, identity, native, attributes, "AGGREGATED");
      fresh.name = attributes[schema?.displayAttribute] || native;
      known.set(native, accounts.put(fresh));
      created++;
    }
    seen.add(native);
  }
  for (const account of accountsIn(store, s)) account.hasEntitlements = entitlementsOfAccount(store, account).length > 0;
  return { created, updated };
}

function loadEntitlements(store: Store, s: Obj, rows: Record<string, string>[], type: string): void {
  const entitlements = store.collection("/entitlements");
  const attribute = accountSchema(store, s)?.attributes?.find((a: Obj) => a.isEntitlement)?.name ?? "groups";
  for (const row of rows) {
    const value = row.value || row.id || row.name;
    if (!value) continue;
    const found = entitlements.find((e) => e.source.id === s.id && e.value === value);
    const fields = { name: row.displayName || row.name || value, description: row.description ?? null, attributes: row };
    if (found) entitlements.update(found, fields);
    else {
      const at = store.now();
      entitlements.put({ id: hexId(), ...fields, attribute, value, sourceSchemaObjectType: type, privileged: false, privilegeLevel: { direct: "NONE", effective: "NONE" }, tags: null, cloudGoverned: false, requestable: false, owner: s.owner, additionalOwners: null, manuallyUpdatedFields: null, accessModelMetadata: { attributes: [] }, created: at, modified: at, source: ref(s, "SOURCE"), segments: [], directPermissions: [] });
    }
  }
}

/**
 * One stretch of an aggregation: it moves from one percentage to another, then ends as `outcome` says.
 * A stalled one that goes on has a second stretch, which starts when the stall is over.
 */
interface Aggregation {
  task: string;
  source: string;
  /** Set for entitlements only. */
  objectType?: string;
  csv?: string | undefined;
  outcome: "done" | "fail" | "stop" | "stall";
  message?: string | undefined;
  /** How long the stall lasts. Without it, for ever. */
  stallMs?: number | undefined;
  /** How long it takes from 0 to 100%, without the stall. */
  fullMs: number;
  from: number;
  to: number;
  begins: number;
  /** Accounts that the first stretch created. */
  created: number;
}

const ENDS = {
  done: { status: "SUCCESS", text: undefined, aggregation: "COMPLETED" },
  fail: { status: "ERROR", text: "The aggregation failed.", aggregation: "TERMINATED" },
  stop: { status: "TERMINATED", text: "The aggregation was terminated.", aggregation: "CANCELLED" },
  stall: { status: undefined, text: undefined, aggregation: "ACCOUNTS_COLLECTED" },
} as const;

const aggregationStatus = (id: string) => `/account-aggregations/${id}/status`;

function startStretch(emulator: Emulator, a: Aggregation): void {
  const wait = a.begins - emulator.store.clock.time;
  emulator.jobs.start("aggregation", a, wait + Math.round((a.fullMs * (a.to - a.from)) / 100));
}

/** Starts an aggregation. The incidents that are on now decide how it goes. */
function startAggregation(ctx: Context, s: Obj, name: string, attributes: Obj, what: { objectType?: string }): Obj {
  const { emulator, store } = ctx;
  const incident = emulator.incidents.aggregation(s);
  const file = firstFile(ctx);
  const t = startTask(emulator, name, s, attributes);
  if (!what.objectType) {
    store.setValue(aggregationStatus(t.id), { start: t.created, status: "STARTED" });
    if (file && incident?.outcome !== "fail") s.accountsFile = { name: file.filename, key: null, uploadTime: store.now(), expiry: null, expired: false, bucket: null };
  }
  startStretch(emulator, {
    ...what, task: t.id, source: s.id, csv: file?.content.toString("utf8"), outcome: incident?.outcome ?? "done", message: incident?.message, stallMs: incident?.stallMs,
    fullMs: emulator.config.jobSeconds * 1000, from: 0, to: incident ? incident.atPercent : 100, begins: store.clock.time, created: 0,
  });
  return t;
}

function endStretch(emulator: Emulator, data: Obj): void {
  const { store } = emulator;
  const a = data as Aggregation;
  const t = store.collection("/task-status").get(a.task);
  const report = (status: string, counts: Obj = {}) => {
    const path = aggregationStatus(a.task);
    if (store.value(path)) store.setValue(path, { start: store.value(path).start, status, ...counts });
  };
  // Changing the task's completion status is how SailPoint's API ends one early.
  if (!t || t.completionStatus) return report("CANCELLED");
  const s = store.collection("/sources").get(a.source);
  if (!s) {
    reportTask(emulator, t, { status: "TERMINATED", percent: t.percentComplete, messages: ["The source was deleted."] });
    return report("TERMINATED");
  }

  const rows = a.csv === undefined ? undefined : parseCsv(a.csv);
  // The second stretch reads the file from the start, because rows can add to an account of an earlier row.
  const part = rows?.slice(0, Math.floor((rows.length * a.to) / 100)) ?? [];
  const { status, text, aggregation } = ENDS[a.outcome];
  const messages = [a.message ?? text].filter((m) => m !== undefined);
  let created = 0;
  if (a.objectType) {
    loadEntitlements(store, s, part, a.objectType);
    reportTask(emulator, t, { status, percent: a.to, messages });
  } else {
    const loaded = part.length ? loadAccounts(store, s, part) : { created: 0, updated: 0 };
    created = a.created + loaded.created;
    const updated = Math.max(0, loaded.updated - a.created);
    if (a.outcome === "done" && !rows) for (const account of accountsIn(store, s).filter((x) => x.uncorrelated)) correlate(account, matchIdentity(store, s, account.attributes));
    const distinct = (list: Record<string, string>[]) => new Set(list.map((row) => row[accountKey(store, s)]).filter(Boolean)).size;
    const all = accountsIn(store, s).length;
    const [total, processed] = a.outcome === "done" ? [all, all] : rows ? [distinct(rows), distinct(part)] : [all, Math.floor((all * a.to) / 100)];
    reportTask(emulator, t, { status, percent: a.to, messages: a.outcome === "done" ? [`${total} accounts, ${created} created, ${updated} updated`] : messages, attributes: { appId: s.id, total, created, updated } });
    // SailPoint gives the counts only in these two states.
    report(aggregation, ["COMPLETED", "ACCOUNTS_COLLECTED"].includes(aggregation) ? { totalAccounts: total, processedAccounts: processed, totalAccountsMarkedForDeletion: 0, deletedAccounts: 0, totalIdentities: total, processedIdentities: processed } : {});
  }
  if (a.outcome === "stall" && a.stallMs !== undefined) {
    startStretch(emulator, { ...a, outcome: "done", message: undefined, from: a.to, to: 100, begins: store.clock.time + a.stallMs, created });
  }
}

export const aggregationJob: JobKind = {
  run: endStretch,
  progress(emulator, { due, data }) {
    const { from, to, begins, task: id } = data as Aggregation;
    const t = emulator.store.collection("/task-status").get(id);
    if (!t || t.completionStatus) return;
    const { time } = emulator.store.clock;
    const percent = time <= begins ? from : Math.floor(from + ((to - from) * (time - begins)) / (due - begins));
    if (percent !== t.percentComplete) reportTask(emulator, t, { percent });
  },
};

/** Account aggregation. With a CSV file it loads the rows. Without one, it re-correlates what is there. */
function aggregateAccounts(ctx: Context): Obj {
  const s = source(ctx);
  const [row] = parseCsv(firstFile(ctx)?.content.toString("utf8") ?? "");
  const key = accountKey(ctx.store, s);
  if (row && !(key in row)) throw badRequest(`The file has no "${key}" column, which is the identity attribute of the account schema.`);
  const t = startAggregation(ctx, s, "Cloud Account Aggregation", { appId: s.id }, {});
  return { success: true, task: { ...legacyTask(t), attributes: { appId: s.id, optimizedAggregation: "enabled" } } };
}

const aggregateEntitlements = (ctx: Context): Obj => legacyTask(startAggregation(ctx, source(ctx), "Cloud Group Aggregation", {}, { objectType: ctx.query.get("objectType") || "group" }));

/** Aggregation endpoints answer with an older task format. */
const legacyTask = (t: Obj): Obj => ({
  id: t.id, type: t.type, name: t.description, uniqueName: t.uniqueName, description: t.description, launcher: t.launcher, created: t.created, launched: t.launched, completed: null, completionStatus: null, parentName: null, messages: [], progress: "Initializing...", attributes: t.attributes, returns: [],
});

function schemaCsv(type: "account" | "entitlement") {
  return (ctx: Context) => {
    const schema = ctx.collection(`/sources/${source(ctx).id}/schemas`).find((s) => (s.name === "account") === (type === "account"));
    return new Reply(Buffer.from(toCsv([(schema?.attributes ?? []).map((a: Obj) => a.name)])), { headers: { "Content-Type": "text/csv" } });
  };
}

function createSchema(ctx: Context): Obj {
  const s = source(ctx);
  const created = ctx.emulator.generic.create(ctx, ctx.path);
  s.schemas = [...(s.schemas ?? []), ref(created, "CONNECTOR_SCHEMA")];
  return created;
}

const account = (ctx: Context) => ctx.item("/accounts");
const accepted = (activityOrTask: Obj) => ({ id: activityOrTask.id });
const allFor = (disabled: boolean) => (ctx: Context) => {
  const identity = identityOf(ctx.store, ctx.params[0]);
  for (const a of accountsOf(ctx.store, identity.id)) setAccountDisabled(ctx.emulator, a, disabled);
  return accepted(task(ctx.emulator, disabled ? "Disable Accounts" : "Enable Accounts", identity));
};
const manyFor = (disabled: boolean) => (ctx: Context) =>
  (ctx.body?.identityIds ?? []).map((id: string) => {
    if (!ctx.collection("/identities").get(id)) return { id, statusCode: 404, message: `Referenced identity "${id}" was not found.` };
    for (const a of accountsOf(ctx.store, id)) setAccountDisabled(ctx.emulator, a, disabled);
    return { id, statusCode: 202, message: null };
  });

function createAccount(ctx: Context): Obj {
  const { sourceId, ...attributes } = ctx.body.attributes ?? {};
  const s = ctx.require("/sources", sourceId);
  const key = accountSchema(ctx.store, s)?.identityAttribute ?? "id";
  const native = attributes[key];
  if (!native) throw badRequest(`attributes.${key} is required: it is the identity attribute of the source "${s.name}".`);
  const accounts = ctx.collection("/accounts");
  if (accounts.find((a) => a.sourceId === s.id && a.nativeIdentity === native)) throw badRequest(`The account "${native}" already exists on "${s.name}".`);
  const identity = matchIdentity(ctx.store, s, attributes) ?? (s.authoritative ? createIdentity(ctx.store, native, attributes) : undefined);
  accounts.put(newAccount(ctx.store, s, identity, native, attributes, "PROVISIONED"));
  return accepted(task(ctx.emulator, "Create Account", s));
}

function removeAccount(ctx: Context): Obj {
  const a = account(ctx);
  ctx.collection("/accounts").delete(a);
  return accepted(activity(ctx.emulator, a.identityId, "DeleteAccount", [{ operation: "DELETE", sourceId: a.sourceId, nativeIdentity: a.nativeIdentity, name: a.name }]));
}

function patchAccount(ctx: Context): Obj {
  const a = account(ctx);
  const next = applyPatch(a, ctx.body);
  const moved = next.identityId !== a.identityId;
  ctx.collection("/accounts").update(a, next);
  if (moved) {
    correlate(a, next.identityId ? identityOf(ctx.store, next.identityId) : undefined);
    a.manuallyCorrelated = Boolean(next.identityId);
  }
  return {};
}

export const sourceHandlers: Handlers = {
  "POST /sources": createSource,
  "DELETE /sources/{}": deleteSource,
  "POST /sources/{}/schemas": createSchema,
  "POST /sources/{}/load-accounts": aggregateAccounts,
  "POST /sources/{}/load-entitlements": aggregateEntitlements,
  "POST /entitlements/aggregate/sources/{}": aggregateEntitlements,
  "POST /sources/{}/remove-accounts": (ctx) => {
    const s = source(ctx);
    for (const a of ctx.collection("/accounts").all()) if (a.sourceId === s.id) ctx.collection("/accounts").delete(a);
    return { type: "TASK_RESULT", id: task(ctx.emulator, "Remove Accounts", s).id, name: null };
  },
  "POST /sources/{}/connector/peek-resource-objects": (ctx) => {
    const s = source(ctx);
    if (ctx.emulator.incidents.connectionError(s) !== undefined) throw unsupported("reading from a source while an incident breaks its connection");
    const limit = ctx.body?.maxCount ?? 25;
    const resourceObjects = ctx.collection("/accounts").all().filter((a) => a.sourceId === s.id).slice(0, limit).map((a) => ({ instance: null, identity: a.nativeIdentity, uuid: a.uuid, previousIdentity: null, name: a.name, objectType: "account", incomplete: false, incremental: false, delete: false, remove: false, missing: null, attributes: a.attributes, finalUpdate: false }));
    return { id: s.id, name: s.name, objectCount: resourceObjects.length, elapsedMillis: 42, resourceObjects };
  },
  "POST /sources/{}/connector/check-connection": (ctx) => {
    const s = source(ctx);
    if (!hasConnection(s)) throw unsupported("testing the connection of a source that is loaded from files");
    const error = ctx.emulator.incidents.connectionError(s);
    return { id: s.id, name: s.name, status: error === undefined ? "SUCCESS" : "FAILURE", elapsedMillis: 42, details: error === undefined ? {} : { error } };
  },
  "GET /sources/{}/source-health": (ctx) => {
    const s = source(ctx);
    return { id: s.id, externalId: null, type: s.type, name: s.name, org: ctx.emulator.config.org, isAuthoritative: s.authoritative, isCluster: Boolean(s.cluster), hostname: "emulator", pod: ctx.emulator.config.pod, iqServiceVersion: null, status: s.status, since: s.since };
  },
  "GET /account-aggregations/{}/status": (ctx) => {
    const status = ctx.store.value(ctx.path);
    if (!status) throw notFound("account aggregation", ctx.params[0]);
    return status;
  },
  "GET /sources/{}/schemas/accounts": schemaCsv("account"),
  "GET /sources/{}/schemas/entitlements": schemaCsv("entitlement"),
  "GET /sources/{}/connections": (ctx) => {
    const s = source(ctx);
    return {
      identityProfiles: ctx.collection("/identity-profiles").all().filter((p) => p.authoritativeSource?.id === s.id).map((p) => ({ id: p.id, name: p.name, identityCount: p.identityCount ?? 0 })),
      credentialProfiles: [], sourceAttributes: (accountSchema(ctx.store, s)?.attributes ?? []).map((a: Obj) => a.name), mappingProfiles: [],
      dependentCustomTransforms: ctx.collection("/transforms").all().filter((t) => JSON.stringify(t).includes(JSON.stringify(s.name))), dependentApps: [], missingDependents: [],
    };
  },

  "GET /accounts": (ctx) => ctx.page(ctx.collection("/accounts").all(), { fields: { "identity.correlated": "identity.id", correlated: "identity.id" } }),
  "POST /accounts": createAccount,
  "PATCH /accounts/{}": patchAccount,
  "PUT /accounts/{}": (ctx) => {
    const a = account(ctx);
    ctx.collection("/accounts").update(a, { attributes: { ...a.attributes, ...ctx.body.attributes } });
    return accepted(activity(ctx.emulator, a.identityId, "ModifyAccount", [{ operation: "MODIFY", sourceId: a.sourceId, nativeIdentity: a.nativeIdentity, name: a.name }]));
  },
  "DELETE /accounts/{}": removeAccount,
  "POST /accounts/{}/remove": removeAccount,
  "GET /accounts/{}/entitlements": (ctx) => ctx.page(entitlementsOfAccount(ctx.store, account(ctx))),
  "GET /entitlements/account/{}/entitlements": (ctx) => ctx.page(entitlementsOfAccount(ctx.store, account(ctx))),
  "POST /accounts/{}/enable": (ctx) => accepted(setAccountDisabled(ctx.emulator, account(ctx), false)),
  "POST /accounts/{}/disable": (ctx) => accepted(setAccountDisabled(ctx.emulator, account(ctx), true)),
  "POST /accounts/{}/unlock": (ctx) => {
    const a = account(ctx);
    ctx.collection("/accounts").update(a, { locked: false });
    return accepted(activity(ctx.emulator, a.identityId, "UnlockAccount", [{ operation: "UNLOCK", sourceId: a.sourceId, nativeIdentity: a.nativeIdentity, name: a.name }]));
  },
  "POST /identities-accounts/{}/enable": allFor(false),
  "POST /identities-accounts/{}/disable": allFor(true),
  "POST /identities-accounts/enable": manyFor(false),
  "POST /identities-accounts/disable": manyFor(true),
};
