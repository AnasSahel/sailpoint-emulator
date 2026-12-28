import { type Context, type Handlers } from "../context.ts";
import { badRequest } from "../errors.ts";
import { accessProfilesOf, accountsOf, entitlementsOf, identityOf, identityState, processIdentity, ref, rolesOf, setLifecycleState, task } from "../model.ts";
import { type Obj, now } from "../store.ts";
import { evaluate } from "../transforms.ts";

const FIELDS = {
  email: "emailAddress",
  firstname: "attributes.firstname",
  lastname: "attributes.lastname",
  cloudStatus: "identityStatus",
  cloudLifecycleState: "attributes.cloudLifecycleState",
  protected: "isProtected",
  "manager.id": "managerRef.id",
};

const target = (ctx: Context) => identityOf(ctx.store, ctx.params[0]);
const taskResult = (t: Obj) => ({ type: "TASK_RESULT", id: t.id, name: null });

function publicIdentity(store: Context["store"], identity: Obj): Obj {
  const config = store.value("/public-identities-config");
  const keys = (config?.attributes ?? []) as { key: string; name: string }[];
  return {
    id: identity.id, name: identity.name, alias: identity.alias, email: identity.emailAddress, status: identity.identityStatus === "ACTIVE" ? "Active" : "Inactive", identityState: identityState(identity),
    manager: identity.managerRef, attributes: keys.map(({ key, name }) => ({ key, name, value: identity.attributes[key] ?? null })),
    // Only used by filters, removed by the response schema.
    firstname: identity.attributes.firstname, lastname: identity.attributes.lastname,
  };
}

/** The access of one identity in the flat form that identity history uses. */
function accessItems(ctx: Context, identity: Obj): Obj[] {
  const { store } = ctx;
  return [
    ...rolesOf(store, identity).map(({ role, source }) => ({ id: role.id, accessType: "role", type: "role", displayName: role.name, sourceName: null, description: role.description ?? "", startDate: null, removeDate: "", revocable: source === "ACCESS_REQUEST" })),
    ...accessProfilesOf(store, identity).map((p) => ({ id: p.id, accessType: "accessProfile", type: "accessProfile", displayName: p.name, sourceName: p.source.name, sourceId: p.source.id, entitlementCount: p.entitlements?.length ?? 0, description: p.description ?? "", appRefs: [], startDate: null, removeDate: null, standalone: Boolean(identity._grants?.ACCESS_PROFILE?.includes(p.id)), revocable: true })),
    ...accountsOf(store, identity.id).map((a) => ({ id: a.id, accessType: "account", type: "account", displayName: a.name, sourceName: a.sourceName, sourceId: a.sourceId, nativeIdentity: a.nativeIdentity, entitlementCount: 0 })),
    ...entitlementsOf(store, identity.id).map((e) => ({ id: e.id, accessType: "entitlement", type: "entitlement", displayName: e.name, sourceName: e.source.name, sourceId: e.source.id, attribute: e.attribute, value: e.value, description: e.description ?? "", standalone: false, privileged: Boolean(e.privileged), cloudGoverned: Boolean(e.cloudGoverned) })),
  ];
}

const historical = (i: Obj) => ({ id: i.id, displayName: i.name, firstName: i.attributes.firstname, lastName: i.attributes.lastname, active: identityState(i) === "ACTIVE", deletedDate: null });

function authUser(ctx: Context, i: Obj): Obj {
  const a = i.attributes;
  return {
    tenant: ctx.emulator.config.org, id: i.id, uid: i.alias, profile: i.id, identificationNumber: a.identificationNumber ?? null, email: i.emailAddress, phone: null, workPhone: null, personalEmail: null, firstname: a.firstname, lastname: a.lastname,
    displayName: i.name, alias: i.alias, lastPasswordChangeDate: null, lastLoginTimestamp: 0, currentLoginTimestamp: 0, lastUnlockTimestamp: null, capabilities: i._capabilities ?? (i.id === ctx.emulator.adminId ? ["ORG_ADMIN"] : []), enabled: i.identityStatus === "ACTIVE",
  };
}

/** Runs an identity profile's attribute mapping for one identity, without saving anything. */
function preview(ctx: Context): Obj {
  const identity = identityOf(ctx.store, ctx.body.identityId);
  const previewAttributes = (ctx.body.identityAttributeConfig?.attributeTransforms ?? []).map((mapping: Obj) => {
    const previousValue = identity.attributes[mapping.identityAttributeName] ?? null;
    try {
      const value = evaluate(mapping.transformDefinition, { store: ctx.store, identity });
      return { name: mapping.identityAttributeName, value: value === null || value === undefined ? null : String(value), previousValue, errorMessages: null };
    } catch (error) {
      return { name: mapping.identityAttributeName, value: null, previousValue, errorMessages: [{ locale: "en-US", localeOrigin: "DEFAULT", text: (error as Error).message }] };
    }
  });
  return { identity: ref(identity, "IDENTITY"), previewAttributes };
}

/** Recalculates identity attributes from the profile's mapping, then the access that roles give. */
export function refresh(ctx: Context, identity: Obj): void {
  const { store } = ctx;
  const authoritative = accountsOf(store, identity.id).find((a) => a.authoritative);
  const profile = authoritative && store.collection("/identity-profiles").find((p) => p.authoritativeSource?.id === authoritative.sourceId);
  for (const mapping of profile?.identityAttributeConfig?.attributeTransforms ?? []) {
    try {
      identity.attributes[mapping.identityAttributeName] = evaluate(mapping.transformDefinition, { store, identity });
    } catch (error) {
      identity.processingState = "ERROR";
      identity.processingDetails = { date: now(), stage: "Identity Refresh", retryCount: 0, stackTrace: null, message: `${mapping.identityAttributeName}: ${(error as Error).message}` };
    }
  }
  identity.name = identity.attributes.displayName ?? identity.name;
  identity.emailAddress = identity.attributes.email ?? identity.emailAddress;
  processIdentity(store, identity);
  store.collection("/identities").update(identity);
}

function deleteIdentity(ctx: Context): undefined {
  const identity = target(ctx);
  if (identity.isProtected) throw badRequest("A protected identity cannot be deleted.");
  if (accountsOf(ctx.store, identity.id).some((a) => a.authoritative)) throw badRequest("The identity still has an authoritative account and cannot be deleted.");
  for (const account of accountsOf(ctx.store, identity.id)) Object.assign(account, { identityId: undefined, identity: undefined, uncorrelated: true });
  ctx.collection("/identities").delete(identity);
}

export const identityHandlers: Handlers = {
  "GET /identities": (ctx) => ctx.page(ctx.collection("/identities").all(), { fields: FIELDS }),
  "GET /identities/{}": target,
  "DELETE /identities/{}": deleteIdentity,
  "POST /identities/process": (ctx) => {
    for (const id of ctx.body?.identityIds ?? []) refresh(ctx, identityOf(ctx.store, id));
    return taskResult(task(ctx.emulator, "Identity Refresh", undefined));
  },
  "POST /identities/{}/set-lifecycle-state": (ctx) => {
    const identity = target(ctx);
    const id = ctx.body.lifecycleStateId;
    for (const profile of ctx.collection("/identity-profiles").all()) {
      const state = ctx.collection(`/identity-profiles/${profile.id}/lifecycle-states`).get(id);
      if (state && state.id === id) return { accountActivityId: setLifecycleState(ctx.emulator, identity, state).id };
    }
    throw badRequest(`No lifecycle state has the ID "${id}".`);
  },
  "GET /identities/{}/role-assignments": (ctx) => {
    const identity = target(ctx);
    return rolesOf(ctx.store, identity).map(({ role, source }) => ({ id: `${identity.id.slice(0, 16)}${role.id.slice(0, 16)}`, role: ref(role, "ROLE"), addedDate: role.created, startDate: null, removeDate: null, comments: null, assignmentSource: source, assigner: null, assignedDimensions: [], assignmentContext: null, accountTargets: [] }));
  },
  "GET /identities/{}/ownership": (ctx) => {
    const id = target(ctx).id;
    const owned = [["ROLE", "/roles"], ["ACCESS_PROFILE", "/access-profiles"], ["SOURCE", "/sources"], ["ENTITLEMENT", "/entitlements"], ["GOVERNANCE_GROUP", "/workgroups"]] as const;
    return { associationDetails: owned.map(([associationType, path]) => ({ associationType, entities: ctx.collection(path).all().filter((x) => x.owner?.id === id).map((x) => ({ id: x.id, name: x.name, type: associationType })) })).filter((d) => d.entities.length) };
  },
  "POST /identities/{}/synchronize-attributes": (ctx) => {
    const t = task(ctx.emulator, "Attribute Synchronization", target(ctx));
    return { id: t.id, status: "SUCCESS", payload: { type: "SYNCHRONIZE_IDENTITY_ATTRIBUTES", dataJson: JSON.stringify({ identityId: ctx.params[0] }) } };
  },
  // The root API answers with plain references, the yearly versions wrap them in `objectRef`.
  "GET /entitlements/identities/{}/entitlements": (ctx) => ctx.slice(entitlementsOf(ctx.store, target(ctx).id).map((e) => ({ ...ref(e, "ENTITLEMENT")!, objectRef: ref(e, "ENTITLEMENT"), tags: [] }))),

  "GET /public-identities": (ctx) => ctx.page(ctx.collection("/identities").all().map((i) => publicIdentity(ctx.store, i)), { fields: { correlated: "id" } }),
  "GET /public-identities-config": (ctx) => ctx.store.value("/public-identities-config") ?? { attributes: [], modified: null, modifiedBy: null },

  "GET /auth-users/{}": (ctx) => authUser(ctx, target(ctx)),
  "PATCH /auth-users/{}": (ctx) => {
    const identity = target(ctx);
    for (const step of ctx.body ?? []) if (step.path === "/capabilities") identity._capabilities = step.value;
    ctx.collection("/identities").update(identity);
    return authUser(ctx, identity);
  },

  "GET /historical-identities": (ctx) => {
    const starts = ctx.query.get("starts-with-query")?.toLowerCase();
    const all = ctx.collection("/identities").all().map(historical);
    return ctx.slice(starts ? all.filter((i) => i.displayName.toLowerCase().startsWith(starts)) : all);
  },
  "GET /historical-identities/{}": (ctx) => {
    const identity = target(ctx);
    const counts = Object.groupBy(accessItems(ctx, identity), (i) => i.accessType);
    return { ...historical(identity), snapshot: now(), attributes: identity.attributes, accessItemCount: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, v!.length])), jobTitle: identity.attributes.title ?? null };
  },
  "GET /historical-identities/{}/access-items": (ctx) => {
    const type = ctx.query.get("type");
    return ctx.slice(accessItems(ctx, target(ctx)).filter((i) => !type || i.accessType === type));
  },
  "GET /historical-identities/{}/start-date": (ctx) => target(ctx).created,

  "POST /identity-profiles/identity-preview": preview,
  "GET /identity-profiles": (ctx) => ctx.page(ctx.collection("/identity-profiles").all().map((p) => withCount(ctx, p))),
  "GET /identity-profiles/{}": (ctx) => withCount(ctx, ctx.item("/identity-profiles")),
  "DELETE /identity-profiles/{}": (ctx) => {
    const profile = ctx.item("/identity-profiles");
    ctx.collection("/identity-profiles").delete(profile);
    ctx.store.dropUnder(`/identity-profiles/${profile.id}/`);
    return taskResult(task(ctx.emulator, "Delete Identity Profile", undefined));
  },
  "GET /identity-profiles/{}/default-identity-attribute-config": (ctx) => ctx.item("/identity-profiles").identityAttributeConfig ?? { enabled: true, attributeTransforms: [] },
  "POST /identity-profiles/{}/process-identities": (ctx) => {
    for (const identity of members(ctx, ctx.item("/identity-profiles"))) refresh(ctx, identity);
    return {};
  },
  "GET /identity-profiles/export": (ctx) => ctx.page(ctx.collection("/identity-profiles").all()).map((object) => ({ version: 1, self: ref(object, "IDENTITY_PROFILE"), object })),
};

function members(ctx: Context, profile: Obj): Obj[] {
  return ctx.collection("/identities").all().filter((i) => accountsOf(ctx.store, i.id).some((a) => a.sourceId === profile.authoritativeSource?.id));
}

const withCount = (ctx: Context, profile: Obj) => ({ ...profile, identityCount: members(ctx, profile).length });

/** Kept here so that other handlers name access paths the same way. */
