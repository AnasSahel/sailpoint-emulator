import type { Context, Handlers } from "../context.ts";
import { badRequest, conflict } from "../errors.ts";
import { ACCESS_PATHS, type AccessType, accessProfilesOf, accessType, activity, entitlementsOf, expand, grant, identityOf, ref, revoke, rolesOf, task } from "../model.ts";
import { type Obj, hexId, uuid } from "../store.ts";

const REQUESTS = "/_access-requests";
const APPROVALS = "/_approvals";

const user = (identity: Obj | undefined) => (identity ? { type: "IDENTITY", id: identity.id, name: identity.name } : undefined);
const nested = (type: AccessType, name: string) => (ctx: Context) => {
  const item = ctx.item(ACCESS_PATHS[type]);
  return ctx.page((item[name] ?? []).flatMap((e: Obj) => ctx.collection("/entitlements").get(e.id) ?? []));
};

/** Checks the references in a new or changed role or access profile, and fills in their names. */
function resolveRefs(ctx: Context, body: Obj): Obj {
  const out: Obj = {};
  if (body.owner?.id) out.owner = ref(identityOf(ctx.store, body.owner.id), "IDENTITY");
  if (body.source?.id) out.source = ref(ctx.require("/sources", body.source.id), "SOURCE");
  if (body.entitlements) out.entitlements = body.entitlements.map((e: Obj) => ref(ctx.require("/entitlements", e.id), "ENTITLEMENT"));
  if (body.accessProfiles) out.accessProfiles = body.accessProfiles.map((p: Obj) => ref(ctx.require("/access-profiles", p.id), "ACCESS_PROFILE"));
  const foreign = out.source && (out.entitlements ?? []).find((e: Obj) => ctx.require("/entitlements", e.id).source.id !== out.source.id);
  if (foreign) throw badRequest(`The entitlement "${foreign.name}" is not on the source "${out.source.name}".`);
  return out;
}

function create(type: AccessType) {
  return (ctx: Context) => {
    const path = ACCESS_PATHS[type];
    if (ctx.collection(path).find((x) => x.name === ctx.body.name)) throw badRequest(`${path.slice(1)}: the name "${ctx.body.name}" is already in use.`);
    return ctx.emulator.generic.create(ctx, path, { enabled: ctx.body.enabled ?? type === "ACCESS_PROFILE", requestable: ctx.body.requestable ?? type === "ACCESS_PROFILE", segments: ctx.body.segments ?? [], ...resolveRefs(ctx, ctx.body) });
  };
}

function deleteAccessProfile(ctx: Context, id: string): void {
  const profile = ctx.require("/access-profiles", id);
  const users = ctx.collection("/roles").all().filter((r) => r.accessProfiles?.some((p: Obj) => p.id === id));
  if (users.length) throw conflict(`The access profile "${profile.name}" is in use by: ${users.map((u) => u.name).join(", ")}.`);
  ctx.collection("/access-profiles").delete(profile);
}

function setRequestable(ctx: Context): Obj[] {
  return (ctx.body as Obj[]).map(({ id, requestable }) => {
    const profile = ctx.collection("/access-profiles").get(id);
    if (!profile) return { id, requestable, status: 404, description: "Access profile not found." };
    ctx.collection("/access-profiles").update(profile, { requestable });
    return { id, requestable, status: 201, description: "Access profile is updated successfully." };
  });
}

function filtered(path: string) {
  return (ctx: Context) => {
    const wanted = (ctx.body?.ammKeyValues ?? []) as { attribute: string; values: string[] }[];
    const items = ctx.collection(path).all().filter((item) =>
      wanted.every(({ attribute, values }) => item.accessModelMetadata?.attributes?.some((a: Obj) => a.key === attribute && a.values?.some((v: Obj) => values.includes(v.value)))),
    );
    return ctx.page(items, { filters: ctx.body?.filters ?? undefined });
  };
}

/** Puts an access model metadata value on a role, access profile or entitlement, or takes it off. */
function metadata(path: string, add: boolean) {
  return (ctx: Context) => {
    const item = ctx.item(path);
    const [, key, value] = ctx.params as [string, string, string];
    const attributes: Obj[] = structuredClone(item.accessModelMetadata?.attributes ?? []);
    let attribute = attributes.find((a) => a.key === key);
    if (!attribute && add) {
      const known = ctx.collection("/access-model-metadata/attributes").get(key);
      attribute = { key, name: known?.name ?? key, multiselect: known?.multiselect ?? false, status: "active", type: known?.type ?? "governance", objectTypes: known?.objectTypes ?? ["general"], description: known?.description ?? "", values: [] };
      attributes.push(attribute);
    }
    if (attribute) {
      attribute.values = attribute.values.filter((v: Obj) => v.value !== value);
      if (add) attribute.values.push({ value, name: value, status: "active" });
    }
    return ctx.collection(path).update(item, { accessModelMetadata: { attributes: attributes.filter((a) => a.values.length) } });
  };
}

// ---- Access requests ----

function approversFor(ctx: Context, request: Obj, item: Obj): Obj[] {
  if (request.requestType === "REVOKE_ACCESS") return (item.revocationRequestConfig?.approvalSchemes ?? []) as Obj[];
  if (request.type !== "ENTITLEMENT") return (item.accessRequestConfig?.approvalSchemes ?? []) as Obj[];
  const scheme = ctx.store.value("/access-request-config")?.entitlementRequestConfig?.grantRequestApprovalSchemes ?? "";
  const names: Record<string, string> = { sourceOwner: "SOURCE_OWNER", entitlementOwner: "OWNER", manager: "MANAGER" };
  return String(scheme).split(",").map((s) => names[s.trim()]).filter(Boolean).map((approverType) => ({ approverType }));
}

function approver(ctx: Context, scheme: Obj, request: Obj, item: Obj): { owner: Obj; scheme: string } {
  const { store, adminId } = ctx.emulator;
  const person = (id: string | undefined) => (id && store.collection("/identities").get(id)) || identityOf(store, adminId);
  const kind = request.type === "ROLE" ? "ROLE_OWNER" : request.type === "ENTITLEMENT" ? "ENTITLEMENT_OWNER" : "ACCESS_PROFILE_OWNER";
  switch (scheme.approverType) {
    case "MANAGER":
      return { owner: person(person(request.requestedFor.id).managerRef?.id), scheme: "MANAGER" };
    case "SOURCE_OWNER":
      return { owner: person(item.source && store.collection("/sources").get(item.source.id)?.owner?.id), scheme: "SOURCE_OWNER" };
    case "GOVERNANCE_GROUP": {
      const member = store.collection(`/workgroups/${scheme.approverId}/members`).all()[0];
      return { owner: person(member?.id), scheme: "GOVERNANCE_GROUP" };
    }
    default:
      return { owner: person(item.owner?.id), scheme: kind };
  }
}

/** Opens the next approval step, or provisions the access when none is left. */
function advance(ctx: Context, request: Obj): void {
  const { store } = ctx;
  const item = store.collection(ACCESS_PATHS[request.type as AccessType]).get(request._itemId);
  const step = request._schemes.shift();
  if (step && item) {
    const { owner, scheme } = approver(ctx, step, request, item);
    const at = ctx.now();
    const approval = store.collection(APPROVALS).put({
      id: hexId(), accessRequestId: request.accessRequestId, name: request.name, created: at, modified: at, requestCreated: request.created, requestType: request.requestType, identityType: "HUMAN", requester: request.requester, requestedFor: request.requestedFor,
      owner: user(owner), requestedObject: { id: item.id, name: item.name, description: item.description ?? "", type: request.type }, requesterComment: request.requesterComment ?? { comment: null, created: request.created, author: request.requester }, previousReviewersComments: [], forwardHistory: [],
      commentRequiredWhenRejected: Boolean(item.accessRequestConfig?.denialCommentsRequired), removeDateUpdateRequested: false, startDateUpdateRequested: false, clientMetadata: request.clientMetadata, requestedAccounts: null, sodViolationContext: null, _requestId: request.id, _scheme: scheme, _state: "PENDING",
    });
    request.approvalIds.push(approval.id);
  } else finish(ctx, request);
  syncDetails(ctx, request);
}

function finish(ctx: Context, request: Obj): void {
  const identity = identityOf(ctx.store, request.requestedFor.id);
  const revoking = request.requestType === "REVOKE_ACCESS";
  const entitlements = expand(ctx.store, request.type, request._itemId);
  (revoking ? revoke : grant)(ctx.store, identity, request.type, request._itemId);
  const record = activity(ctx.emulator, identity.id, "appRequest", entitlements.map((e) => ({ name: request.name, operation: revoking ? "REMOVE" : "ADD", attribute: e.attribute, value: e.value, sourceId: e.source.id, approvalStatus: "FINISHED", accountRequestInfo: { requestedObjectId: request._itemId, requestedObjectName: request.name, requestedObjectType: request.type } })), { requesterId: request.requester.id, clientMetadata: request.clientMetadata });
  Object.assign(request, { state: "REQUEST_COMPLETED", cancelable: false, modified: ctx.now(), accountActivityItemId: record.items[0]?.id ?? record.id, _activityId: record.id });
}

function syncDetails(ctx: Context, request: Obj): void {
  const approvals = ctx.collection(APPROVALS).all().filter((a) => a._requestId === request.id);
  request.approvalDetails = approvals.map((a) => ({ approvalId: a.id, forwarded: a.forwardHistory.length > 0, forwardHistory: a.forwardHistory, originalOwner: a.owner, currentOwner: a.owner, currentOwners: [a.owner], reviewedBy: a.reviewedBy ?? null, reviewedByIdentities: a.reviewedBy ? [a.reviewedBy] : [], modified: a.modified, status: a._state, scheme: a._scheme, errorMessages: null, comment: a.reviewerComment?.comment ?? null, approverComments: null, startDate: null, removeDate: null, timeoutConfig: null, approvalCriteria: null }));
  const phase = (name: string, state: string, result: string | null) => ({ started: request.created, finished: state === "COMPLETED" ? request.modified : null, name, state, result, phaseReference: null });
  const open = request.state === "EXECUTING";
  const done = request.state === "REQUEST_COMPLETED";
  request.accessRequestPhases = [phase("APPROVAL_PHASE", open ? "EXECUTING" : "COMPLETED", open ? null : done ? "SUCCESSFUL" : "FAILED"), phase("PROVISIONING_PHASE", open ? "PENDING" : done ? "COMPLETED" : "NOT_EXECUTED", done ? "SUCCESSFUL" : null)];
  ctx.collection(REQUESTS).put(request);
}

function requestAccess(ctx: Context): Obj {
  const { body } = ctx;
  const requestType = body.requestType ?? "GRANT_ACCESS";
  const wanted: { identityId: string; items: Obj[] }[] = body.requestedForWithRequestedItems?.length
    ? body.requestedForWithRequestedItems.map((r: Obj) => ({ identityId: r.identityId, items: r.requestedItems }))
    : (body.requestedFor ?? []).map((identityId: string) => ({ identityId, items: body.requestedItems ?? [] }));
  if (!wanted.length || wanted.some((w) => !w.items?.length)) throw badRequest("requestedFor and requestedItems are required.");
  if (requestType === "REVOKE_ACCESS" && wanted.length > 1) throw badRequest("Revoke requests can only be made for one identity at a time.");
  const requester = identityOf(ctx.store, ctx.me);

  // Check everything first, so that a bad item does not leave half a request behind.
  const plan = wanted.map(({ identityId, items }) => {
    const identity = identityOf(ctx.store, identityId);
    return { identity, items: items.map((r) => {
      const type = accessType(r.type);
      const item = ctx.require(ACCESS_PATHS[type], r.id);
      if (requestType === "GRANT_ACCESS" && !item.requestable) throw badRequest(`${type} "${item.name}" is not requestable.`);
      if (item.accessRequestConfig?.commentsRequired && !r.comment) throw badRequest(`A comment is required to request "${item.name}".`);
      return { type, item, asked: r };
    }) };
  });

  const newRequests: Obj[] = [];
  const existingRequests: Obj[] = [];
  for (const { identity, items } of plan) {
    const accessRequestId = hexId();
    const fresh: Obj[] = [];
    for (const { type, item, asked } of items) {
      const open = ctx.collection(REQUESTS).find((r) => r.state === "EXECUTING" && r._itemId === item.id && r.requestedFor.id === identity.id && r.requestType === requestType);
      if (open) {
        existingRequests.push(tracking(identity, [open], open.accessRequestId));
        continue;
      }
      const at = ctx.now();
      const request: Obj = {
        id: hexId(), accessRequestId, name: item.name, type, description: item.description ?? "", state: "EXECUTING", requestType, created: at, modified: at, requester: user(requester), requestedFor: user(identity), identityType: "HUMAN", approvalDetails: [], approvalIds: [], manualWorkItemDetails: null, errorMessages: null,
        cancelledRequestDetails: null, requesterComment: asked.comment ? { comment: asked.comment, created: at, author: user(requester) } : null, sodViolationContext: null, provisioningDetails: null, preApprovalTriggerDetails: null, startDate: asked.startDate ?? null, removeDate: asked.removeDate ?? null, cancelable: true,
        clientMetadata: asked.clientMetadata ?? body.clientMetadata ?? null, requestedAccounts: null, _itemId: item.id, _schemes: [],
      };
      request._schemes = [...approversFor(ctx, request, item)];
      fresh.push(ctx.collection(REQUESTS).put(request));
      advance(ctx, request);
    }
    if (fresh.length) newRequests.push(tracking(identity, fresh, accessRequestId));
  }
  return { newRequests, existingRequests };
}

const tracking = (identity: Obj, requests: Obj[], accessRequestId: string): Obj => ({ requestedFor: identity.id, requestedItemsDetails: requests.map((r) => ({ type: r.type, id: r._itemId })), attributesHash: 0, accessRequestIds: [accessRequestId] });

function decide(ctx: Context, id: string, approved: boolean): void {
  const approval = pending(ctx, id);
  const reviewer = user(identityOf(ctx.store, ctx.me));
  const comment = ctx.body?.comment ?? null;
  if (!approved && approval.commentRequiredWhenRejected && !comment) throw badRequest("A comment is required to reject this request.");
  Object.assign(approval, { _state: approved ? "APPROVED" : "REJECTED", state: approved ? "APPROVED" : "REJECTED", reviewedBy: reviewer, reviewerComment: comment ? { comment, created: ctx.now(), author: reviewer } : null });
  ctx.collection(APPROVALS).update(approval);
  const request = ctx.require(REQUESTS, approval._requestId);
  if (approved) advance(ctx, request);
  else {
    Object.assign(request, { state: "REJECTED", cancelable: false, modified: ctx.now() });
    syncDetails(ctx, request);
  }
}

function pending(ctx: Context, id: string): Obj {
  const approval = ctx.require(APPROVALS, id);
  if (approval._state !== "PENDING") throw badRequest(`The approval "${id}" is already ${approval._state.toLowerCase()}.`);
  return approval;
}

function close(ctx: Context, request: Obj, state: "CANCELLED" | "TERMINATED", comment: string): void {
  if (request.state !== "EXECUTING") throw badRequest(`The access request "${request.id}" is already finished.`);
  for (const id of request.approvalIds) {
    const approval = ctx.collection(APPROVALS).get(id);
    if (approval?._state === "PENDING") approval._state = "CANCELLED";
  }
  Object.assign(request, { state, cancelable: false, modified: ctx.now(), cancelledRequestDetails: { comment, owner: user(identityOf(ctx.store, ctx.me)), modified: ctx.now() } });
  syncDetails(ctx, request);
}

const requestsBy = (ctx: Context, ids: string[]) =>
  ids.map((id) => {
    const found = ctx.collection(REQUESTS).all().filter((r) => r.accessRequestId === id || r.id === id || r.accountActivityItemId === id);
    if (!found.length) ctx.require(REQUESTS, id);
    return found;
  }).flat();

function approvals(state: "PENDING" | "DONE") {
  return (ctx: Context) => {
    const owner = ctx.who("owner-id");
    return ctx.page(ctx.collection(APPROVALS).all().filter((a) => (state === "PENDING" ? a._state === "PENDING" : a._state === "APPROVED" || a._state === "REJECTED") && (!owner || a.owner.id === owner)));
  };
}

function statuses(ctx: Context): Obj[] {
  const [who, by, on] = [ctx.who("requested-for"), ctx.who("requested-by"), ctx.who("regarding-identity")];
  const state = ctx.query.get("request-state");
  return ctx.page(
    ctx.collection(REQUESTS).all().filter((r) => (!who || r.requestedFor.id === who) && (!by || r.requester.id === by) && (!on || [r.requestedFor.id, r.requester.id].includes(on)) && (!state || (r.state === "EXECUTING") === (state === "EXECUTING"))),
    { fields: { accountActivityItemId: "accountActivityItemId", accessRequestId: "accessRequestId", status: "state" } },
  );
}

function requestable(ctx: Context): Obj[] {
  const identityId = ctx.who("identity-id");
  const types = ctx.query.get("types")?.split(",").map(accessType) ?? ["ACCESS_PROFILE", "ROLE"];
  const term = ctx.query.get("term")?.toLowerCase();
  const identity = identityId ? identityOf(ctx.store, identityId) : undefined;
  const held = new Set<string>(identity ? [...rolesOf(ctx.store, identity).map((r) => r.role.id), ...accessProfilesOf(ctx.store, identity).map((p) => p.id), ...entitlementsOf(ctx.store, identity.id).map((e) => e.id)] : []);
  const open = new Map(ctx.collection(REQUESTS).all().filter((r) => r.state === "EXECUTING" && r.requestedFor.id === identityId).map((r) => [r._itemId, r.id]));
  const status = (id: string) => (!identity ? null : held.has(id) ? "ASSIGNED" : open.has(id) ? "PENDING" : "AVAILABLE");
  const wanted = ctx.query.get("statuses")?.split(",");
  const items = (types as AccessType[]).flatMap((type) =>
    ctx.collection(ACCESS_PATHS[type]).all().filter((x) => x.requestable && x.enabled !== false).map((x) => ({ id: x.id, name: x.name, created: x.created, modified: x.modified, description: x.description ?? "", type, requestStatus: status(x.id), identityRequestId: open.get(x.id) ?? null, ownerRef: x.owner ? { ...x.owner, email: null } : null, requestCommentsRequired: Boolean(x.accessRequestConfig?.commentsRequired) })),
  );
  return ctx.page(items.filter((i) => (!term || `${i.name} ${i.description}`.toLowerCase().includes(term)) && (!wanted || wanted.includes(i.requestStatus ?? ""))));
}

// ---- Separation of duties ----

/** The policies that a set of entitlements would break. */
function violations(ctx: Context, held: Set<string>): Obj[] {
  const side = (criteria: Obj) => criteria?.criteriaList?.filter((c: Obj) => held.has(c.id)) ?? [];
  return ctx.collection("/sod-policies").all().flatMap((policy) => {
    const { leftCriteria, rightCriteria } = policy.conflictingAccessCriteria ?? {};
    const [left, right] = [side(leftCriteria), side(rightCriteria)];
    if (policy.state !== "ENFORCED" || !left.length || !right.length) return [];
    const mark = (list: Obj[]) => ({ criteriaList: list.map((c) => ({ existing: true, type: "ENTITLEMENT", id: c.id, name: c.name })) });
    return [{ policy: { type: "SOD_POLICY", id: policy.id, name: policy.name }, conflictingAccessCriteria: { leftCriteria: mark(left), rightCriteria: mark(right) } }];
  });
}

function predict(ctx: Context): Obj {
  const identity = identityOf(ctx.store, ctx.body.identityId);
  const held = new Set(entitlementsOf(ctx.store, identity.id).map((e) => e.id));
  for (const r of ctx.body.accessRefs ?? []) for (const e of expand(ctx.store, accessType(r.type ?? "ENTITLEMENT"), r.id)) held.add(e.id);
  return { violationContexts: violations(ctx, held), preventSetting: "NONE" };
}

// ---- Governance groups ----

function members(ctx: Context, add: boolean): Obj[] {
  const group = ctx.item("/workgroups");
  const list = ctx.collection(`/workgroups/${group.id}/members`);
  const result = (ctx.body as Obj[]).map(({ id }) => {
    const identity = ctx.collection("/identities").get(id);
    if (!identity) return { id, status: 404, description: `Identity "${id}" was not found.` };
    const present = list.get(id);
    if (add) {
      if (present) return { id, status: 409, description: "The identity is already a member." };
      list.put({ ...user(identity), id, email: identity.emailAddress });
      return { id, status: 201, description: "Identity is added into Governance Group members list." };
    }
    if (!present) return { id, status: 404, description: "The identity is not a member." };
    list.delete(present);
    return { id, status: 204, description: "Identity deleted from Governance Group members list." };
  });
  ctx.collection("/workgroups").update(group, { memberCount: list.size });
  return result;
}

const accepted = () => ({});

export const accessHandlers: Handlers = {
  "POST /access-profiles": create("ACCESS_PROFILE"),
  "POST /roles": create("ROLE"),
  "DELETE /access-profiles/{}": (ctx) => deleteAccessProfile(ctx, ctx.params[0]!),
  "POST /access-profiles/bulk-delete": (ctx) => {
    const inUse: Obj[] = [];
    for (const id of ctx.body.accessProfileIds ?? []) {
      const usedBy = ctx.collection("/roles").all().filter((r) => r.accessProfiles?.some((p: Obj) => p.id === id)).map((r) => ({ type: "ROLE", id: r.id, name: r.name }));
      if (usedBy.length) inUse.push({ accessProfileId: id, usedBy });
    }
    if (inUse.length && !ctx.body.bestEffortOnly) return { taskId: null, pending: [], inUse };
    const pending = (ctx.body.accessProfileIds ?? []).filter((id: string) => !inUse.some((u) => u.accessProfileId === id));
    for (const id of pending) deleteAccessProfile(ctx, id);
    return { taskId: task(ctx.emulator, "Delete Access Profiles", undefined).id, pending, inUse };
  },
  "POST /access-profiles/bulk-update-requestable": setRequestable,
  "POST /roles/bulk-delete": (ctx) => {
    for (const id of ctx.body.roleIds ?? []) ctx.collection("/roles").delete(ctx.require("/roles", id));
    return { type: "TASK_RESULT", id: task(ctx.emulator, "Delete Roles", undefined).id, name: null };
  },
  "GET /access-profiles/{}/entitlements": nested("ACCESS_PROFILE", "entitlements"),
  "GET /roles/{}/entitlements": nested("ROLE", "entitlements"),
  "GET /roles/{}/assigned-identities": (ctx) => {
    const role = ctx.item("/roles");
    return ctx.page(ctx.collection("/identities").all().flatMap((i) => rolesOf(ctx.store, i).filter((r) => r.role.id === role.id).map((r) => ({ id: i.id, aliasName: i.alias, name: i.name, email: i.emailAddress ?? "", roleAssignmentSource: r.source }))));
  },
  "POST /roles/filter": filtered("/roles"),
  "POST /access-profiles/filter": filtered("/access-profiles"),
  "POST /roles/{}/access-model-metadata/{}/values/{}": metadata("/roles", true),
  "DELETE /roles/{}/access-model-metadata/{}/values/{}": metadata("/roles", false),
  "POST /access-profiles/{}/access-model-metadata/{}/values/{}": metadata("/access-profiles", true),
  "DELETE /access-profiles/{}/access-model-metadata/{}/values/{}": metadata("/access-profiles", false),
  "POST /entitlements/{}/access-model-metadata/{}/values/{}": metadata("/entitlements", true),
  "DELETE /entitlements/{}/access-model-metadata/{}/values/{}": metadata("/entitlements", false),
  "GET /entitlements/{}/parents": (ctx) => (ctx.item("/entitlements"), []),
  "GET /entitlements/{}/children": (ctx) => (ctx.item("/entitlements"), []),
  "POST /entitlements/bulk-update": (ctx) => {
    for (const id of ctx.body.entitlementIds ?? []) {
      const item = ctx.require("/entitlements", id);
      for (const step of ctx.body.jsonPatch ?? []) item[step.path.replace(/^\//, "")] = step.value;
      ctx.collection("/entitlements").update(item);
    }
  },

  "GET /requestable-objects": requestable,
  "POST /access-requests": requestAccess,
  "GET /access-request-status": statuses,
  "GET /access-request-administration": statuses,
  "POST /access-requests/cancel": (ctx) => {
    for (const r of requestsBy(ctx, [ctx.body.accountActivityId])) close(ctx, r, "CANCELLED", ctx.body.comment);
    return accepted();
  },
  "POST /access-requests/bulk-cancel": (ctx) => {
    for (const r of requestsBy(ctx, ctx.body.accessRequestIds)) close(ctx, r, "CANCELLED", ctx.body.comment);
    return accepted();
  },
  "POST /access-requests/close": (ctx) => {
    for (const r of requestsBy(ctx, ctx.body.accessRequestIds)) close(ctx, r, "TERMINATED", ctx.body.message ?? "Closed by an administrator.");
    return accepted();
  },
  "GET /access-request-approvals/pending": approvals("PENDING"),
  "GET /access-request-approvals/completed": approvals("DONE"),
  "GET /access-request-approvals/approval-summary": (ctx) => {
    const owner = ctx.who("owner-id") ?? ctx.me;
    const count = (state: string) => ctx.collection(APPROVALS).all().filter((a) => a._state === state && a.owner.id === owner).length;
    return { pending: count("PENDING"), approved: count("APPROVED"), rejected: count("REJECTED") };
  },
  "GET /access-request-approvals/{}/approvers": (ctx) =>
    ctx.slice(requestsBy(ctx, [ctx.params[0]!]).flatMap((r) => ctx.collection(APPROVALS).all().filter((a) => a._requestId === r.id)).map((a) => ({ id: a.owner.id, email: ctx.collection("/identities").get(a.owner.id)?.emailAddress ?? "", name: a.owner.name, approvalId: a.id, type: "Identity" }))),
  "POST /access-request-approvals/{}/approve": (ctx) => (decide(ctx, ctx.params[0]!, true), accepted()),
  "POST /access-request-approvals/{}/reject": (ctx) => (decide(ctx, ctx.params[0]!, false), accepted()),
  "POST /access-request-approvals/bulk-approve": (ctx) => {
    for (const id of ctx.body.approvalIds) pending(ctx, id);
    for (const id of ctx.body.approvalIds) decide(ctx, id, true);
    return accepted();
  },
  "POST /access-request-approvals/{}/forward": (ctx) => {
    const approval = pending(ctx, ctx.params[0]!);
    const next = identityOf(ctx.store, ctx.body.newOwnerId);
    approval.forwardHistory.push({ oldApproverName: approval.owner.name, newApproverName: next.name, comment: ctx.body.comment, modified: ctx.now(), forwarderName: identityOf(ctx.store, ctx.me).name, reassignmentType: "MANUAL_REASSIGNMENT" });
    ctx.collection(APPROVALS).update(approval, { owner: user(next) });
    syncDetails(ctx, ctx.require(REQUESTS, approval._requestId));
    return accepted();
  },

  "POST /sod-violations/predict": predict,
  "POST /sod-violations/check": (ctx) => {
    const { violationContexts } = predict(ctx);
    return { requestId: uuid(), created: ctx.now(), violationContexts };
  },

  "GET /workgroups/{}/members": (ctx) => ctx.page(ctx.collection(`/workgroups/${ctx.item("/workgroups").id}/members`).all()),
  "POST /workgroups/{}/members/bulk-add": (ctx) => members(ctx, true),
  "POST /workgroups/{}/members/bulk-delete": (ctx) => members(ctx, false),
  "POST /workgroups/bulk-delete": (ctx) =>
    (ctx.body.ids ?? []).map((id: string) => {
      const group = ctx.collection("/workgroups").get(id);
      if (!group) return { id, status: 404, description: "Governance Group was not found." };
      ctx.collection("/workgroups").delete(group);
      ctx.store.dropUnder(`/workgroups/${id}/`);
      return { id, status: 204, description: "Governance Group deleted successfully." };
    }),

  "GET /account-activities": (ctx) => {
    const [who, by] = [ctx.who("requested-for"), ctx.who("requested-by")];
    return ctx.page(ctx.collection("/account-activities").all().filter((a) => (!who || a.targetIdentitySummary?.id === who) && (!by || a.requesterIdentitySummary?.id === by)));
  },
};
