import type { Emulator } from "./emulator.ts";
import { badRequest, notFound } from "./errors.ts";
import type { Json } from "./schema.ts";
import { type Obj, type Store, hexId } from "./store.ts";

/**
 * The rules that connect resources: who has which access, and what provisioning does to accounts.
 *
 * Account attributes are the source of truth for entitlements, as on a real source. Roles and access
 * profiles that someone was granted by request are kept on the identity in `_grants`.
 */
export type AccessType = "ACCESS_PROFILE" | "ROLE" | "ENTITLEMENT";
export const ACCESS_PATHS: Record<AccessType, string> = { ACCESS_PROFILE: "/access-profiles", ROLE: "/roles", ENTITLEMENT: "/entitlements" };

export const ref = (item: Obj | undefined, type: string) => (item ? { type, id: item.id, name: item.name } : null);
const list = (v: Json): Json[] => ([] as Json[]).concat(v ?? []);

export function identityOf(store: Store, id: string | undefined): Obj {
  const identity = id ? store.collection("/identities").get(id) : undefined;
  if (!identity) throw notFound("identity", id ?? "");
  return identity;
}

export const accountsOf = (store: Store, identityId: string) => store.collection("/accounts").all().filter((a) => a.identityId === identityId);

export function entitlementsOfAccount(store: Store, account: Obj): Obj[] {
  return store
    .collection("/entitlements")
    .all()
    .filter((e) => e.source.id === account.sourceId && list(account.attributes?.[e.attribute]).includes(e.value));
}

export const entitlementsOf = (store: Store, identityId: string) => accountsOf(store, identityId).flatMap((a) => entitlementsOfAccount(store, a));

export function identityState(identity: Obj): string {
  return identity._state ?? "ACTIVE";
}

/** Evaluates a role's membership criteria for one identity. */
function meets(store: Store, criteria: Obj | null | undefined, identity: Obj): boolean {
  if (!criteria) return false;
  const children = list(criteria.children).filter(Boolean);
  if (criteria.operation === "AND") return children.length > 0 && children.every((c) => meets(store, c, identity));
  if (criteria.operation === "OR") return children.some((c) => meets(store, c, identity));
  const { type, property = "", sourceId } = criteria.key ?? {};
  // Properties are written `attribute.department`.
  const name = property.replace(/^attribute\./, "");
  const found = type === "IDENTITY" ? [identity.attributes?.[name]] : accountsOf(store, identity.id).filter((a) => !sourceId || a.sourceId === sourceId).flatMap((a) => list(a.attributes?.[name]));
  const actual = found.map((v) => String(v ?? "").toLowerCase());
  const wanted = (criteria.values?.length ? list(criteria.values) : [criteria.stringValue]).map((v) => String(v ?? "").toLowerCase());
  const any = (test: (a: string, w: string) => boolean) => actual.some((a) => wanted.some((w) => test(a, w)));
  switch (criteria.operation) {
    case "EQUALS":
      return any((a, w) => a === w);
    case "NOT_EQUALS":
      return !any((a, w) => a === w);
    case "CONTAINS":
      return any((a, w) => a.includes(w));
    case "DOES_NOT_CONTAIN":
      return !any((a, w) => a.includes(w));
    case "STARTS_WITH":
      return any((a, w) => a.startsWith(w));
    case "ENDS_WITH":
      return any((a, w) => a.endsWith(w));
    case "GREATER_THAN":
      return any((a, w) => a > w);
    case "GREATER_THAN_EQUALS":
      return any((a, w) => a >= w);
    case "LESS_THAN":
      return any((a, w) => a < w);
    case "LESS_THAN_EQUALS":
      return any((a, w) => a <= w);
    default:
      return false;
  }
}

export interface Assignment {
  role: Obj;
  source: "ACCESS_REQUEST" | "ROLE_MEMBERSHIP";
}

export function rolesOf(store: Store, identity: Obj): Assignment[] {
  const out: Assignment[] = [];
  for (const role of store.collection("/roles").all()) {
    const members = role.membership;
    const automatic =
      role.enabled !== false &&
      identityState(identity) === "ACTIVE" &&
      (members?.type === "IDENTITY_LIST" ? list(members.identities).some((i) => i.id === identity.id) : meets(store, members?.criteria, identity));
    if (automatic) out.push({ role, source: "ROLE_MEMBERSHIP" });
    else if (identity._grants?.ROLE?.includes(role.id)) out.push({ role, source: "ACCESS_REQUEST" });
  }
  return out;
}

export function accessProfilesOf(store: Store, identity: Obj): Obj[] {
  const ids = new Set<string>(identity._grants?.ACCESS_PROFILE ?? []);
  for (const { role } of rolesOf(store, identity)) for (const profile of list(role.accessProfiles)) ids.add(profile.id);
  return [...ids].flatMap((id) => store.collection("/access-profiles").get(id) ?? []);
}

/** The entitlements that a role, access profile or entitlement stands for. */
export function expand(store: Store, type: AccessType, id: string): Obj[] {
  const item = store.collection(ACCESS_PATHS[type]).get(id);
  if (!item) return [];
  if (type === "ENTITLEMENT") return [item];
  const direct = list(item.entitlements).flatMap((e) => store.collection("/entitlements").get(e.id) ?? []);
  const nested = type === "ROLE" ? list(item.accessProfiles).flatMap((p) => expand(store, "ACCESS_PROFILE", p.id)) : [];
  return [...new Set([...direct, ...nested])];
}

/** Adds an entitlement value to the identity's account on that source, creating the account if needed. */
function provision(store: Store, identity: Obj, entitlement: Obj): void {
  const accounts = store.collection("/accounts");
  let account = accounts.find((a) => a.identityId === identity.id && a.sourceId === entitlement.source.id);
  if (!account) {
    const source = store.collection("/sources").get(entitlement.source.id);
    if (!source) return;
    account = accounts.put(newAccount(store, source, identity, identity.alias, { ...accountAttributes(store, source, identity) }, "PROVISIONED"));
  }
  const current = account.attributes[entitlement.attribute];
  if (list(current).includes(entitlement.value)) return;
  account.attributes[entitlement.attribute] = [...list(current), entitlement.value];
  accounts.update(account, { hasEntitlements: true });
}

/** Fills the account schema's attributes from identity attributes with the usual names. */
function accountAttributes(store: Store, source: Obj, identity: Obj): Obj {
  const a = identity.attributes;
  const known: Obj = {
    sAMAccountName: identity.alias, username: identity.alias, login: identity.alias, id: identity.alias, uid: a.uid,
    mail: a.email, email: a.email, givenName: a.firstname, firstName: a.firstname, sn: a.lastname, lastName: a.lastname,
    displayName: identity.name, name: identity.name, department: a.department, title: a.title,
  };
  const schema = store.collection(`/sources/${source.id}/schemas`).find((s) => s.name === "account");
  return Object.fromEntries(list(schema?.attributes).filter((x) => known[x.name] !== undefined).map((x) => [x.name, known[x.name]]));
}

export function newAccount(store: Store, source: Obj, identity: Obj | undefined, nativeIdentity: string, attributes: Obj, origin: "AGGREGATED" | "PROVISIONED"): Obj {
  const created = store.now();
  const account: Obj = {
    id: hexId(), name: nativeIdentity, created, modified: created, sourceId: source.id, sourceName: source.name,
    connectionType: source.connectionType ?? "direct", isMachine: false, attributes, authoritative: Boolean(source.authoritative),
    description: null, disabled: false, locked: false, nativeIdentity, systemAccount: false, uuid: null,
    manuallyCorrelated: false, hasEntitlements: false, sourceOwner: source.owner, features: (source.features ?? []).join(", "),
    origin, ownerIdentity: null, ownerGroup: null, recommendation: null, type: null,
  };
  correlate(account, identity);
  account.hasEntitlements = entitlementsOfAccount(store, account).length > 0;
  return account;
}

export function correlate(account: Obj, identity: Obj | undefined): void {
  account.identityId = identity?.id;
  account.identity = identity ? ref(identity, "IDENTITY") : undefined;
  account.uncorrelated = !identity;
  account.cloudLifecycleState = identity?.attributes.cloudLifecycleState ?? null;
  account.identityState = identity ? identityState(identity) : null;
}

export function grant(store: Store, identity: Obj, type: AccessType, id: string): void {
  if (type !== "ENTITLEMENT") {
    identity._grants ??= {};
    identity._grants[type] = [...new Set([...(identity._grants[type] ?? []), id])];
    store.collection("/identities").update(identity);
  }
  for (const entitlement of expand(store, type, id)) provision(store, identity, entitlement);
}

export function revoke(store: Store, identity: Obj, type: AccessType, id: string): void {
  if (type !== "ENTITLEMENT" && identity._grants?.[type]) {
    identity._grants[type] = identity._grants[type].filter((x: string) => x !== id);
    store.collection("/identities").update(identity);
  }
  // Entitlements that another role or access profile still gives stay in place.
  const kept = new Set(accessProfilesOf(store, identity).flatMap((p) => expand(store, "ACCESS_PROFILE", p.id)).concat(rolesOf(store, identity).flatMap((r) => expand(store, "ROLE", r.role.id))));
  for (const entitlement of expand(store, type, id)) {
    if (kept.has(entitlement) && type !== "ENTITLEMENT") continue;
    for (const account of accountsOf(store, identity.id).filter((a) => a.sourceId === entitlement.source.id)) {
      account.attributes[entitlement.attribute] = list(account.attributes[entitlement.attribute]).filter((v) => v !== entitlement.value);
      store.collection("/accounts").update(account, { hasEntitlements: entitlementsOfAccount(store, account).length > 0 });
    }
  }
}

/** What identity processing does here: gives everyone the access that their roles stand for. */
export function processIdentity(store: Store, identity: Obj): void {
  for (const { role } of rolesOf(store, identity)) for (const e of expand(store, "ROLE", role.id)) provision(store, identity, e);
  identity.lastRefresh = store.now();
}

export const setAccountDisabled = (emulator: Emulator, account: Obj, disabled: boolean) => {
  emulator.store.collection("/accounts").update(account, { disabled });
  return activity(emulator, account.identityId, disabled ? "DisableAccount" : "EnableAccount", [{ operation: disabled ? "DISABLE" : "ENABLE", sourceId: account.sourceId, nativeIdentity: account.nativeIdentity, name: account.name }]);
};

/** Moves an identity to a lifecycle state and applies that state's account actions and access. */
export function setLifecycleState(emulator: Emulator, identity: Obj, state: Obj): Obj {
  const { store } = emulator;
  identity.lifecycleState = { stateName: state.technicalName, manuallyUpdated: true };
  identity.attributes.cloudLifecycleState = state.technicalName;
  identity._state = state.identityState ?? (state.technicalName === "active" ? "ACTIVE" : "INACTIVE_LONG_TERM");
  identity.identityStatus = identity._state === "ACTIVE" ? "ACTIVE" : "DISABLED";
  store.collection("/identities").update(identity);
  for (const account of accountsOf(store, identity.id)) {
    correlate(account, identity);
    for (const step of list(state.accountActions)) {
      const applies = step.allSources ? !list(step.excludeSourceIds).includes(account.sourceId) : list(step.sourceIds).includes(account.sourceId);
      if (!applies) continue;
      if (step.action === "DELETE") store.collection("/accounts").delete(account);
      else store.collection("/accounts").update(account, { disabled: step.action === "DISABLE" });
    }
  }
  for (const id of list(state.accessProfileIds)) grant(store, identity, "ACCESS_PROFILE", id);
  if (state.accessActionConfiguration?.removeAllAccessEnabled) {
    for (const e of entitlementsOf(store, identity.id)) revoke(store, identity, "ENTITLEMENT", e.id);
    identity._grants = {};
  }
  return activity(emulator, identity.id, "LifecycleStateChange", [{ operation: "MODIFY", attribute: "cloudLifecycleState", value: state.technicalName }]);
}

/** Records a finished account activity, plus the matching audit event for search. */
export function activity(emulator: Emulator, identityId: string | undefined, type: string, items: Obj[], extra: Obj = {}): Obj {
  const { store, adminId } = emulator;
  const identity = identityId ? store.collection("/identities").get(identityId) : undefined;
  const requester = store.collection("/identities").get(extra.requesterId ?? adminId);
  const summary = (i: Obj | undefined) => (i ? { id: i.id, name: i.name, identityId: i.id, completed: true } : null);
  const created = store.now();
  const id = hexId();
  const record = store.collection("/account-activities").put({
    id, name: id, created, modified: created, completed: created, completionStatus: "SUCCESS", executionStatus: "COMPLETED", type,
    requesterIdentitySummary: summary(requester), targetIdentitySummary: summary(identity), errors: [], warnings: [],
    items: items.map((item) => ({ id: hexId(), requested: created, approvalStatus: null, provisioningStatus: "FINISHED", ...item })),
    clientMetadata: extra.clientMetadata ?? null,
  });
  event(emulator, { type: "PROVISIONING", action: type, operation: items[0]?.operation ?? "MODIFY", actor: requester, target: identity, name: `${type.replace(/([a-z])([A-Z])/g, "$1 $2")} Passed` });
  return record;
}

export function event(emulator: Emulator, e: { type: string; action: string; operation: string; name: string; actor?: Obj | undefined; target?: Obj | undefined; attributes?: Obj }): void {
  emulator.store.collection("/_events").put({
    id: hexId(), created: emulator.store.now(), synced: emulator.store.now(), stack: "emulator", type: e.type, action: e.action, operation: e.operation, name: e.name,
    technicalName: `${e.action.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}_PASSED`, status: "PASSED", objects: ["IDENTITY"],
    actor: { name: e.actor?.alias ?? "System" }, target: { name: e.target?.alias ?? e.target?.name ?? "" }, attributes: e.attributes ?? {}, trackingNumber: hexId(),
  });
}

export type TaskEnd = "SUCCESS" | "WARNING" | "ERROR" | "TERMINATED";

/** A background job that finishes at once. */
export function task(emulator: Emulator, name: string, target: Obj | undefined): Obj {
  const started = startTask(emulator, name, target);
  reportTask(emulator, started, { status: "SUCCESS" });
  return started;
}

/** The record of a background job that is still to be done. `reportTask` tells how it goes. */
export function startTask(emulator: Emulator, name: string, target: Obj | undefined, attributes: Obj = {}): Obj {
  const at = emulator.store.now();
  return emulator.store.collection("/task-status").put({
    id: hexId(), type: "QUARTZ", uniqueName: `${name} ${at}`, description: name, parentName: null, launcher: "slpt.admin",
    target: target ? { id: target.id, type: target.connector ? "APPLICATION" : "IDENTITY", name: target.name } : null,
    created: at, modified: at, launched: at, completed: null, completionStatus: null, messages: [], returns: [], attributes, progress: "Started", percentComplete: 0,
    taskDefinitionSummary: { id: hexId(), uniqueName: name, description: name, parentName: name, executor: "emulator", arguments: {} },
  });
}

/** Notes how far a task is, or with a `status`, that it ended there. */
export function reportTask(emulator: Emulator, task: Obj, report: { status?: TaskEnd | undefined; percent?: number; messages?: string[]; attributes?: Obj }): void {
  const { status, percent = 100, messages, attributes } = report;
  emulator.store.collection("/task-status").update(task, {
    percentComplete: percent, ...(attributes && { attributes }),
    ...(status && { completed: emulator.store.now(), completionStatus: status, progress: "Completed" }),
    ...(messages && {
      messages: messages.map((text) => ({
        type: status === "ERROR" || status === "TERMINATED" ? "ERROR" : status === "WARNING" ? "WARN" : "INFO",
        localizedText: { locale: "en-US", message: text }, key: text, parameters: [],
      })),
    }),
  });
}

export function accessType(value: string): AccessType {
  const type = value?.toUpperCase().replace(/([a-z])([A-Z])/g, "$1_$2");
  if (!(type in ACCESS_PATHS)) throw badRequest(`Unknown access type "${value}".`);
  return type as AccessType;
}
