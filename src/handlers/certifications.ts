import type { Context, Handlers } from "../context.ts";
import { badRequest } from "../errors.ts";
import { type AccessType, accessProfilesOf, accountsOf, entitlementsOfAccount, identityOf, revoke, rolesOf } from "../model.ts";
import { searchMatcher } from "../search.ts";
import { type Obj, hexId } from "../store.ts";
import { documents } from "./search.ts";

/** Campaigns generate certifications (one per reviewer), which hold review items (one per access). */
const ITEMS = "/_review-items";
const campaign = (ctx: Context) => ctx.item("/campaigns");
const certification = (ctx: Context) => ctx.item("/certifications");
const itemsOf = (ctx: Context, certificationId: string) => ctx.collection(ITEMS).all().filter((i) => i._certificationId === certificationId);
const reviewer = (i: Obj) => ({ id: i.id, name: i.name, email: i.emailAddress ?? null, type: "IDENTITY", created: i.created, modified: i.modified });

function createCampaign(ctx: Context): Obj {
  const { type } = ctx.body;
  if (!["MANAGER", "SOURCE_OWNER", "SEARCH"].includes(type)) throw badRequest(`The emulator runs MANAGER, SOURCE_OWNER and SEARCH campaigns, not ${type}.`);
  for (const id of ctx.body.sourceOwnerCampaignInfo?.sourceIds ?? []) ctx.require("/sources", id);
  return ctx.emulator.generic.create(ctx, "/campaigns", {
    status: "STAGED", deadline: ctx.body.deadline ?? new Date(ctx.store.clock.time + 14 * 86_400_000).toISOString(), correlatedStatus: ctx.body.correlatedStatus ?? "CORRELATED", emailNotificationEnabled: ctx.body.emailNotificationEnabled ?? false,
    autoRevokeAllowed: ctx.body.autoRevokeAllowed ?? false, recommendationsEnabled: ctx.body.recommendationsEnabled ?? false, mandatoryCommentRequirement: ctx.body.mandatoryCommentRequirement ?? "NO_DECISIONS", totalCertifications: 0, completedCertifications: 0, alerts: null,
  });
}

/** Who reviews whom. */
function assignments(ctx: Context, c: Obj): Map<string, { identities: Obj[]; sourceId?: string }[]> {
  const identities = ctx.collection("/identities").all();
  const out = new Map<string, { identities: Obj[]; sourceId?: string }[]>();
  const add = (reviewerId: string, part: { identities: Obj[]; sourceId?: string }) => out.set(reviewerId, [...(out.get(reviewerId) ?? []), part]);
  if (c.type === "MANAGER") {
    for (const person of identities) if (person.managerRef) add(person.managerRef.id, { identities: [person] });
  } else if (c.type === "SOURCE_OWNER") {
    for (const id of c.sourceOwnerCampaignInfo?.sourceIds ?? ctx.collection("/sources").all().map((s) => s.id)) {
      const source = ctx.require("/sources", id);
      if (source.owner) add(source.owner.id, { identities, sourceId: id });
    }
  } else {
    const info = c.searchCampaignInfo ?? {};
    const matches = info.query ? searchMatcher({ query: { query: info.query } }, ctx.store.clock.time) : undefined;
    const ids = new Set(info.identityIds ?? (matches ? documents(ctx.emulator, "identities").filter(matches).map((d) => d.id) : []));
    add(info.reviewer?.id ?? info.reviewerId ?? ctx.me, { identities: identities.filter((i) => ids.has(i.id)) });
  }
  return out;
}

function reviewItems(ctx: Context, person: Obj, sourceId: string | undefined): Obj[] {
  const { store } = ctx;
  const item = (type: AccessType, x: Obj, details: Obj) => ({ id: hexId(), completed: false, newAccess: false, decision: null, comments: null, accessSummary: { access: { type, id: x.id, name: x.name }, entitlement: null, accessProfile: null, role: null, ...details } });
  const common = (x: Obj) => ({ id: x.id, name: x.name, description: x.description ?? null, privileged: Boolean(x.privileged), cloudGoverned: false, owner: null });
  const items: Obj[] = [];
  for (const account of accountsOf(store, person.id)) {
    if (sourceId && account.sourceId !== sourceId) continue;
    for (const e of entitlementsOfAccount(store, account)) {
      items.push(item("ENTITLEMENT", e, { entitlement: { ...common(e), attributeName: e.attribute, attributeValue: e.value, sourceSchemaObjectType: e.sourceSchemaObjectType, sourceName: e.source.name, sourceType: null, sourceId: e.source.id, hasPermissions: false, isPermission: false, revocable: true, containsDataAccess: false, dataAccess: null, account: { nativeIdentity: account.nativeIdentity, disabled: account.disabled, locked: account.locked, type: "ACCOUNT", id: account.id, name: account.name, created: account.created, modified: account.modified } } }));
    }
  }
  if (sourceId) return items;
  for (const p of accessProfilesOf(store, person)) items.push(item("ACCESS_PROFILE", p, { accessProfile: { ...common(p), endDate: null, entitlements: [], created: p.created, modified: p.modified } }));
  for (const { role, source } of rolesOf(store, person)) items.push(item("ROLE", role, { role: { ...common(role), revocable: source === "ACCESS_REQUEST", requestable: role.requestable, endDate: null, accessProfiles: [], entitlements: [] } }));
  return items;
}

function activate(ctx: Context): Obj {
  const c = campaign(ctx);
  if (c.status !== "STAGED") throw badRequest(`Only a STAGED campaign can be activated. This one is ${c.status}.`);
  const kind = { MANAGER: "Manager Access Review for", SOURCE_OWNER: "Source Owner Access Review for", SEARCH: "Access Review for" }[c.type as string];
  let total = 0;
  for (const [reviewerId, parts] of assignments(ctx, c)) {
    const id = hexId();
    const who = identityOf(ctx.store, reviewerId);
    let count = 0;
    const people = new Set<string>();
    for (const part of parts) {
      for (const person of part.identities) {
        for (const item of reviewItems(ctx, person, part.sourceId)) {
          people.add(person.id);
          count++;
          ctx.collection(ITEMS).put({ ...item, _certificationId: id, identitySummary: { id: person.id, name: person.name, identityId: person.id, completed: false } });
        }
      }
    }
    if (!count) continue;
    total++;
    ctx.collection("/certifications").put({
      id, name: `${kind} ${who.name}`, created: ctx.now(), modified: ctx.now(), completed: false, identitiesCompleted: 0, identitiesTotal: people.size, decisionsMade: 0, decisionsTotal: count, due: c.deadline, signed: null, reviewer: reviewer(who), reassignment: null, hasErrors: false, errorMessage: null, phase: "ACTIVE",
      campaign: { id: c.id, name: c.name, type: "CAMPAIGN", campaignType: c.type, description: c.description, correlatedStatus: c.correlatedStatus, mandatoryCommentRequirement: c.mandatoryCommentRequirement },
    });
  }
  ctx.collection("/campaigns").update(c, { status: "ACTIVE", totalCertifications: total, completedCertifications: 0 });
  return {};
}

function recount(ctx: Context, cert: Obj): Obj {
  const items = itemsOf(ctx, cert.id);
  const open = new Set(items.filter((i) => !i.decision).map((i) => i.identitySummary.id));
  for (const i of items) i.identitySummary.completed = !open.has(i.identitySummary.id);
  return ctx.collection("/certifications").update(cert, { decisionsMade: items.filter((i) => i.decision).length, identitiesCompleted: cert.identitiesTotal - open.size });
}

function decide(ctx: Context): Obj {
  const cert = certification(ctx);
  if (cert.phase === "SIGNED") throw badRequest("The certification is already signed off.");
  if (ctx.body.length > 250) throw badRequest("At most 250 decisions can be sent at once.");
  const rule = cert.campaign.mandatoryCommentRequirement;
  for (const d of ctx.body as Obj[]) {
    const item = ctx.require(ITEMS, d.id);
    if (item._certificationId !== cert.id) throw badRequest(`The item "${d.id}" belongs to another certification.`);
    if (!d.comments && (rule === "ALL_DECISIONS" || (rule === "REVOKE_ONLY_DECISIONS" && d.decision === "REVOKE"))) throw badRequest("A comment is required for this decision.");
    ctx.collection(ITEMS).update(item, { decision: d.decision, comments: d.comments ?? null, completed: true });
  }
  return recount(ctx, cert);
}

/** Signing off carries out the revocations and closes the campaign after the last one. */
function signOff(ctx: Context, cert: Obj): Obj {
  if (cert.phase === "SIGNED") throw badRequest("The certification is already signed off.");
  const items = itemsOf(ctx, cert.id);
  if (items.some((i) => !i.decision)) throw badRequest("Every item needs a decision before sign-off.");
  for (const i of items) if (i.decision === "REVOKE") revoke(ctx.store, identityOf(ctx.store, i.identitySummary.id), i.accessSummary.access.type, i.accessSummary.access.id);
  ctx.collection("/certifications").update(cert, { phase: "SIGNED", signed: ctx.now(), completed: true });
  const c = ctx.collection("/campaigns").get(cert.campaign.id);
  if (c) {
    const done = ctx.collection("/certifications").all().filter((x) => x.campaign.id === c.id && x.completed).length;
    ctx.collection("/campaigns").update(c, { completedCertifications: done, ...(done >= c.totalCertifications && { status: "COMPLETED" }) });
  }
  return cert;
}

function summaries(ctx: Context): Obj[] {
  const byPerson = new Map(itemsOf(ctx, certification(ctx).id).map((i) => [i.identitySummary.id, i.identitySummary]));
  return [...byPerson.values()];
}

function decisionSummary(ctx: Context): Obj {
  const items = itemsOf(ctx, certification(ctx).id);
  const out: Obj = { accountDecisionsMade: 0, accountDecisionsTotal: 0, accountsApproved: 0, accountsRevoked: 0 };
  for (const [type, one, many] of [["ENTITLEMENT", "entitlement", "entitlements"], ["ACCESS_PROFILE", "accessProfile", "accessProfiles"], ["ROLE", "role", "roles"]] as const) {
    const mine = items.filter((i) => i.accessSummary.access.type === type);
    const count = (decision: string) => mine.filter((i) => i.decision === decision).length;
    Object.assign(out, { [`${one}DecisionsMade`]: mine.filter((i) => i.decision).length, [`${one}DecisionsTotal`]: mine.length, [`${many}Approved`]: count("APPROVE"), [`${many}Revoked`]: count("REVOKE") });
  }
  return out;
}

/** Moves whole certifications, or some items of one, to another reviewer. */
function reassign(ctx: Context): Obj {
  const cert = certification(ctx);
  const next = identityOf(ctx.store, ctx.body.reassignTo);
  const ids = new Set((ctx.body.reassign as Obj[]).map((r) => r.id));
  const moving = itemsOf(ctx, cert.id).filter((i) => ids.has(i.id) || ids.has(i.identitySummary.id));
  if (!moving.length) throw badRequest("None of the items to reassign belong to this certification.");
  if (moving.length === cert.decisionsTotal) return ctx.collection("/certifications").update(cert, { reviewer: reviewer(next) });
  const id = hexId();
  for (const i of moving) i._certificationId = id;
  const people = (certId: string) => new Set(itemsOf(ctx, certId).map((i) => i.identitySummary.id)).size;
  const fresh = ctx.collection("/certifications").put({
    ...structuredClone(cert), id, reviewer: reviewer(next), decisionsTotal: moving.length, identitiesTotal: people(id), created: ctx.now(),
    reassignment: { from: { id: cert.id, name: cert.name, type: "CERTIFICATION", reviewer: cert.reviewer }, comment: ctx.body.reason, reassignmentTrailDTOs: [] },
  });
  recount(ctx, fresh);
  Object.assign(cert, { decisionsTotal: cert.decisionsTotal - moving.length, identitiesTotal: people(cert.id) });
  const c = ctx.collection("/campaigns").get(cert.campaign.id);
  if (c) ctx.collection("/campaigns").update(c, { totalCertifications: c.totalCertifications + 1 });
  return recount(ctx, cert);
}

export const certificationHandlers: Handlers = {
  "POST /campaigns": createCampaign,
  "POST /campaigns/{}/activate": activate,
  "POST /campaigns/{}/complete": (ctx) => {
    const c = campaign(ctx);
    if (c.status !== "ACTIVE") throw badRequest(`Only an ACTIVE campaign can be completed. This one is ${c.status}.`);
    const decision = ctx.body?.autoCompleteAction ?? "APPROVE";
    for (const cert of ctx.collection("/certifications").all().filter((x) => x.campaign.id === c.id && !x.completed)) {
      for (const item of itemsOf(ctx, cert.id)) if (!item.decision) Object.assign(item, { decision, completed: true });
      recount(ctx, cert);
      signOff(ctx, cert);
    }
    ctx.collection("/campaigns").update(c, { status: "COMPLETED" });
    return {};
  },
  "POST /campaigns/{}/reassign": (ctx) => {
    const c = campaign(ctx);
    const next = identityOf(ctx.store, ctx.body.reassignTo?.id);
    for (const id of ctx.body.certificationIds ?? []) ctx.collection("/certifications").update(ctx.require("/certifications", id), { reviewer: reviewer(next) });
    return ctx.collection("/certification-tasks").put({ id: hexId(), type: "ADMIN_REASSIGN", targetType: "CAMPAIGN", targetId: c.id, status: "SUCCESS", errors: [], reassignmentTrailDTOs: [], created: ctx.now() });
  },
  "POST /campaigns/delete": (ctx) => {
    for (const id of ctx.body.ids ?? []) {
      ctx.collection("/campaigns").delete(ctx.require("/campaigns", id));
      for (const cert of ctx.collection("/certifications").all().filter((x) => x.campaign.id === id)) {
        for (const item of itemsOf(ctx, cert.id)) ctx.collection(ITEMS).delete(item);
        ctx.collection("/certifications").delete(cert);
      }
    }
    return {};
  },
  "GET /campaign-filters": (ctx) => {
    const all = ctx.collection("/campaign-filters").all();
    return { items: ctx.slice(all), count: all.length };
  },
  "POST /campaign-filters": (ctx) => ctx.emulator.generic.create(ctx, "/campaign-filters", { isSystemFilter: false }),
  "POST /campaign-filters/{}": (ctx) => ctx.collection("/campaign-filters").update(ctx.item("/campaign-filters"), { ...ctx.body, id: ctx.params[0] }),

  "GET /certifications": (ctx) => {
    const who = ctx.who("reviewer-identity");
    return ctx.page(ctx.collection("/certifications").all().filter((c) => !who || c.reviewer.id === who)
      // The beta API has its own names for these.
      .map((c) => ({ ...c, campaignRef: c.campaign, entitiesCompleted: c.identitiesCompleted, entitiesTotal: c.identitiesTotal })));
  },
  "GET /certifications/{}/access-review-items": (ctx) => {
    const type = { entitlements: "ENTITLEMENT", "access-profiles": "ACCESS_PROFILE", roles: "ROLE" };
    const kinds = Object.entries(type).filter(([param]) => ctx.query.get(param)).map(([, t]) => t);
    return ctx.page(itemsOf(ctx, certification(ctx).id).filter((i) => !kinds.length || kinds.includes(i.accessSummary.access.type)));
  },
  "POST /certifications/{}/decide": decide,
  "POST /certifications/{}/sign-off": (ctx) => signOff(ctx, certification(ctx)),
  "POST /certifications/{}/reassign": reassign,
  "GET /certifications/{}/identity-summaries": (ctx) => ctx.page(summaries(ctx)),
  "GET /certifications/{}/identity-summaries/{}": (ctx) => summaries(ctx).find((s) => s.id === ctx.params[1]) ?? ctx.require("/_identity-summaries", ctx.params[1]!),
  "GET /certifications/{}/decision-summary": decisionSummary,
  "GET /certifications/{}/access-summaries/{}": (ctx) => {
    const byAccess = new Map(itemsOf(ctx, certification(ctx).id).filter((i) => i.accessSummary.access.type === ctx.params[1]).map((i) => [i.accessSummary.access.id, i.accessSummary]));
    return ctx.page([...byAccess.values()]);
  },
  "GET /certifications/{}/reviewers": (ctx) => ctx.page([certification(ctx).reviewer]),
};
