import { randomBytes } from "node:crypto";
import type { Context, Handlers } from "../context.ts";
import type { Emulator } from "../emulator.ts";
import { badRequest, notFound } from "../errors.ts";
import type { JobKind } from "../jobs.ts";
import { ACCESS_PATHS, identityOf, ref } from "../model.ts";
import { applyPatch } from "../patch.ts";
import type { Json } from "../schema.ts";
import { type Obj, type Store, hexId, uuid } from "../store.ts";
import { transformProblem } from "../transforms.ts";

const secret = () => randomBytes(32).toString("hex");

// ---- Configuration export and import (sp-config) ----

const CONFIG_OBJECTS: Record<string, string> = {
  ACCESS_PROFILE: "/access-profiles", CAMPAIGN_FILTER: "/campaign-filters", CONNECTOR_RULE: "/connector-rules", FORM_DEFINITION: "/form-definitions", GOVERNANCE_GROUP: "/workgroups", IDENTITY_PROFILE: "/identity-profiles", PASSWORD_POLICY: "/password-policies", ROLE: "/roles",
  RULE: "/rules", SEGMENT: "/segments", SERVICE_DESK_INTEGRATION: "/service-desk-integrations", SOD_POLICY: "/sod-policies", SOURCE: "/sources", TAG: "/tags", TRANSFORM: "/transforms", TRIGGER_SUBSCRIPTION: "/trigger-subscriptions", WORKFLOW: "/workflows",
};
/** Types that SailPoint accepts and that never have content here. */
const EMPTY_TYPES = new Set(["ACCESS_REQUEST_CONFIG", "ATTR_SYNC_SOURCE_CONFIG", "AUTH_ORG", "IDENTITY_OBJECT_CONFIG", "LIFECYCLE_STATE", "NOTIFICATION_TEMPLATE", "PUBLIC_IDENTITIES_CONFIG"]);
const EXPORTS = "/_sp-config-exports";
const IMPORTS = "/_sp-config-imports";

function checkTypes({ includeTypes }: Obj): void {
  for (const type of includeTypes ?? []) if (!CONFIG_OBJECTS[type] && !EMPTY_TYPES.has(type)) throw badRequest(`The object type "${type}" cannot be exported.`);
}

function selected(store: Store, options: Obj): [type: string, items: Obj[]][] {
  const { includeTypes, excludeTypes, objectOptions } = options;
  const types = includeTypes?.length ? includeTypes : Object.keys(CONFIG_OBJECTS);
  return types.filter((t: string) => CONFIG_OBJECTS[t] && !excludeTypes?.includes(t)).map((type: string) => {
    const { includedIds = [], includedNames = [] } = objectOptions?.[type] ?? {};
    const all = store.collection(CONFIG_OBJECTS[type]!).all();
    return [type, includedIds?.length || includedNames?.length ? all.filter((o) => includedIds?.includes(o.id) || includedNames?.includes(o.name)) : all];
  });
}

const publicFields = (item: Obj) => Object.fromEntries(Object.entries(item).filter(([k]) => !k.startsWith("_")));

/** Starts an export or an import, which `configJob` does when its time has come. */
function startConfigJob(ctx: Context, type: "EXPORT" | "IMPORT", description: string, data: Obj): Obj {
  const { emulator } = ctx;
  const j = newConfigJob(emulator, type, description);
  emulator.jobs.start("config", { ...data, id: j.id, type }, emulator.config.jobSeconds * 1000);
  return jobView(j);
}

function newConfigJob({ store }: Emulator, type: "EXPORT" | "IMPORT", description: string): Obj {
  const at = store.now();
  return store.collection(type === "EXPORT" ? EXPORTS : IMPORTS).put({ id: uuid(), jobId: "", status: "IN_PROGRESS", type, description, expiration: new Date(store.clock.time + 7 * 86_400_000).toISOString(), created: at, modified: at });
}

const finish = ({ store }: Emulator, j: Obj, result: Obj) => store.collection(j.type === "EXPORT" ? EXPORTS : IMPORTS).update(j, { status: "COMPLETE", completed: store.now(), ...result });
const jobView = (j: Obj) => ({ ...publicFields(j), jobId: j.id });

/** The file that a job made, or a 404 while it is not there yet. */
function download(ctx: Context, path: string, field: string): Json {
  const j = ctx.item(path);
  if (j.status !== "COMPLETE") throw notFound("result of the unfinished job", j.id);
  return j[field];
}

export const configJob: JobKind = {
  run(emulator, { id, type, options, bundle, preview }) {
    const j = emulator.store.collection(type === "EXPORT" ? EXPORTS : IMPORTS).get(id);
    if (!j) return;
    if (type === "EXPORT") finish(emulator, j, { _bundle: exported(emulator, options) });
    else finish(emulator, j, { _results: imported(emulator, bundle, options, preview) });
  },
};

function exported({ store, config }: Emulator, options: Obj): Obj {
  const objects = selected(store, options).flatMap(([type, items]) => items.map((o) => ({ version: 1, self: { type, id: o.id ?? o.name, name: o.name }, object: structuredClone(publicFields(o)) })));
  return { version: 1, timestamp: store.now(), tenant: config.org, description: options.description ?? "", options: { excludeTypes: options.excludeTypes ?? [], includeTypes: options.includeTypes ?? [], objectOptions: options.objectOptions ?? {} }, objects };
}

function exportConfig(ctx: Context): Obj {
  const options = ctx.body ?? {};
  checkTypes(options);
  return startConfigJob(ctx, "EXPORT", options.description ?? "", { options });
}

function importConfig(ctx: Context): Obj {
  const parse = (text: string | undefined, what: string): Json => {
    try {
      return text === undefined ? undefined : JSON.parse(text);
    } catch {
      throw badRequest(`The ${what} is not valid JSON.`);
    }
  };
  const bundle = parse(ctx.files.data?.content.toString("utf8") ?? ctx.body?.data, "import file");
  if (!Array.isArray(bundle?.objects)) throw badRequest('Send the exported file as the multipart field "data".');
  const options = parse(ctx.files.options?.content.toString("utf8") ?? ctx.body?.options, "options field") ?? {};
  return startConfigJob(ctx, "IMPORT", bundle.description ?? "", { bundle, options, preview: ctx.query.get("preview") === "true" });
}

/** Matches objects by ID first and by name second, like the tenant, so a bundle can move between tenants. */
function imported(emulator: Emulator, bundle: Obj, options: Obj, preview: boolean): Obj {
  const results: Obj = {};
  let backup: Obj | undefined;
  if (!preview) {
    backup = newConfigJob(emulator, "EXPORT", "");
    finish(emulator, backup, { _bundle: exported(emulator, {}) });
  }

  for (const { self, object } of bundle.objects as Obj[]) {
    if (options.includeTypes?.length && !options.includeTypes.includes(self.type)) continue;
    if (options.excludeTypes?.includes(self.type)) continue;
    const result = (results[self.type] ??= { infos: [], warnings: [], errors: [], importedObjects: [] });
    const note = (list: Obj[], key: string, text: string) => list.push({ key, text, details: {} });
    const path = CONFIG_OBJECTS[self.type];
    const problem = !path ? `Objects of type ${self.type} cannot be imported.` : self.type === "TRANSFORM" ? transformProblem(object) : undefined;
    if (problem || !path) {
      note(result.errors, "IMPORT_FAILED", `${self.name}: ${problem}`);
      continue;
    }
    const items = emulator.store.collection(path);
    const existing = items.get(self.id) ?? items.find((x) => x.name === self.name);
    note(result.infos, existing ? "OBJECT_UPDATED" : "OBJECT_CREATED", `${self.name} ${preview ? "would be" : "was"} ${existing ? "updated" : "created"}.`);
    if (!preview) {
      if (existing) items.update(existing, { ...object, id: existing.id });
      else items.put({ ...object, id: object.id ?? self.id });
    }
    result.importedObjects.push({ type: self.type, id: existing?.id ?? self.id, name: self.name });
  }
  return { results, exportJobId: backup?.id ?? null };
}

// ---- Tokens and API clients ----

const newToken = (ctx: Context) => {
  const { body } = ctx;
  return ctx.collection("/personal-access-tokens").put({
    id: hexId(), name: body.name, scope: body.scope ?? ["sp:scopes:all"], owner: ref(identityOf(ctx.store, ctx.me), "IDENTITY"), created: ctx.now(), lastUsed: null, managed: false, accessTokenValiditySeconds: body.accessTokenValiditySeconds ?? 43_200,
    expirationDate: body.expirationDate ?? null, userAwareTokenNeverExpires: Boolean(body.userAwareTokenNeverExpires), integrationId: null, sendNotifications: false, _secret: secret(),
  });
};
/** The secret is shown once, in the answer to the create request. */
const withSecret = (item: Obj) => ({ ...item, secret: item._secret });

// ---- Transforms ----

function checkTransform(ctx: Context, id?: string): void {
  const { name, type } = ctx.body;
  if (!name || !type) throw badRequest("name and type are required.");
  const problem = transformProblem(ctx.body);
  if (problem) throw badRequest(problem);
  if (ctx.collection("/transforms").find((t) => t.name === name && t.id !== id)) throw badRequest(`A transform with the name "${name}" already exists.`);
}

/** Built-in transforms are read-only. */
function ownTransform(ctx: Context): Obj {
  const transform = ctx.item("/transforms");
  if (transform.internal) throw badRequest(`"${transform.name}" is an internal transform and cannot be changed.`);
  return transform;
}

// ---- Tags ----

const TAGGED = "/tagged-objects";
const TAGGABLE: Record<string, string> = { ...ACCESS_PATHS, IDENTITY: "/identities", SOURCE: "/sources", CAMPAIGN: "/campaigns", SOD_POLICY: "/sod-policies" };

function setTags(ctx: Context, objectRef: Obj, tags: string[]): Obj {
  const path = TAGGABLE[objectRef.type];
  if (!path) throw badRequest(`Objects of type ${objectRef.type} cannot be tagged.`);
  const target = ctx.require(path, objectRef.id);
  const names = [...new Set(tags.map((t) => t.toUpperCase()))];
  for (const name of names) if (!ctx.collection("/tags").find((t) => t.name === name)) ctx.collection("/tags").put({ id: uuid(), name, created: ctx.now(), modified: ctx.now(), tagCategoryRefs: [] });
  const old = tagged(ctx, objectRef.type, objectRef.id);
  if (old) ctx.collection(TAGGED).delete(old);
  return ctx.collection(TAGGED).put({ id: `${objectRef.type}:${objectRef.id}`, objectRef: { type: objectRef.type, id: objectRef.id, name: target.name }, tags: names });
}
const tagged = (ctx: Context, type: string, id: string) => ctx.collection(TAGGED).get(`${type}:${id}`);
const taggedOr404 = (ctx: Context) => {
  const found = tagged(ctx, ctx.params[0]!, ctx.params[1]!);
  if (!found) throw notFound("tagged object", ctx.params[1]);
  return found;
};

export const configHandlers: Handlers = {
  "POST /sp-config/export": exportConfig,
  "GET /sp-config/export/{}": (ctx) => jobView(ctx.item(EXPORTS)),
  "GET /sp-config/export/{}/download": (ctx) => download(ctx, EXPORTS, "_bundle"),
  "POST /sp-config/import": importConfig,
  "GET /sp-config/import/{}": (ctx) => jobView(ctx.item(IMPORTS)),
  "GET /sp-config/import/{}/download": (ctx) => download(ctx, IMPORTS, "_results"),
  "GET /sp-config/config-objects": () => Object.keys(CONFIG_OBJECTS).map((objectType) => ({ objectType, referenceExtractors: [], signatureRequired: false, internalImportAllowed: false, alwaysResolveById: false, legacyObject: false, onePerTenant: false, exportable: true, rules: { takeFromTargetRules: [], defaultRules: [], editable: true } })),

  "GET /personal-access-tokens": (ctx) => {
    const owner = ctx.who("owner-id");
    return ctx.page(ctx.collection("/personal-access-tokens").all().filter((t) => !owner || t.owner?.id === owner));
  },
  "POST /personal-access-tokens": (ctx) => withSecret(newToken(ctx)),
  "PATCH /personal-access-tokens/bulk-update": (ctx) => {
    const tokens = ctx.collection("/personal-access-tokens");
    return (ctx.body.ids as string[]).map((id) => {
      const token = ctx.require("/personal-access-tokens", id);
      return tokens.update(token, applyPatch(token, ctx.body.patch));
    });
  },
  "POST /oauth-clients": (ctx) => withSecret(ctx.emulator.generic.create(ctx, "/oauth-clients", { redirectUris: ctx.body.redirectUris ?? null, scope: ctx.body.scope ?? ["sp:scopes:all"], type: ctx.body.type ?? "CONFIDENTIAL", _secret: secret() })),

  "POST /transforms": (ctx) => {
    checkTransform(ctx);
    return ctx.collection("/transforms").put({ id: uuid(), name: ctx.body.name, type: ctx.body.type, attributes: ctx.body.attributes ?? {}, internal: false });
  },
  "PUT /transforms/{}": (ctx) => {
    const transform = ownTransform(ctx);
    if (ctx.body.name !== transform.name || ctx.body.type !== transform.type) throw badRequest("The name and type of a transform cannot be changed.");
    checkTransform(ctx, transform.id);
    return ctx.collection("/transforms").update(transform, { attributes: ctx.body.attributes ?? {} });
  },
  "DELETE /transforms/{}": (ctx) => ctx.collection("/transforms").delete(ownTransform(ctx)),
  "GET /transforms": (ctx) => {
    const name = ctx.query.get("name");
    return ctx.page(ctx.collection("/transforms").all().filter((t) => !name || t.name === name));
  },

  "POST /tags": (ctx) => {
    const name = String(ctx.body.name).toUpperCase();
    if (ctx.collection("/tags").find((t) => t.name === name)) throw badRequest(`The tag "${name}" already exists.`);
    return ctx.collection("/tags").put({ id: uuid(), name, created: ctx.now(), modified: ctx.now(), tagCategoryRefs: [] });
  },
  "GET /tagged-objects/{}": (ctx) => ctx.page(ctx.collection(TAGGED).all().filter((t) => t.objectRef.type === ctx.params[0])),
  "GET /tagged-objects/{}/{}": taggedOr404,
  "PUT /tagged-objects/{}/{}": (ctx) => setTags(ctx, { type: ctx.params[0], id: ctx.params[1] }, ctx.body.tags ?? []),
  "DELETE /tagged-objects/{}/{}": (ctx) => ctx.collection(TAGGED).delete(taggedOr404(ctx)),
  "POST /tagged-objects": (ctx) => setTags(ctx, ctx.body.objectRef ?? {}, ctx.body.tags ?? []),
  "POST /tagged-objects/bulk-add": (ctx) =>
    ((ctx.body.objectRefs ?? []) as Obj[]).map((r) => setTags(ctx, r, [...(ctx.body.operation === "MERGE" ? [] : (tagged(ctx, r.type, r.id)?.tags ?? [])), ...(ctx.body.tags ?? [])])),
  "POST /tagged-objects/bulk-remove": (ctx) => {
    const gone = new Set(((ctx.body.tags ?? []) as string[]).map((t) => t.toUpperCase()));
    for (const r of (ctx.body.objectRefs ?? []) as Obj[]) {
      const item = tagged(ctx, r.type, r.id);
      if (item) setTags(ctx, r, item.tags.filter((t: string) => !gone.has(t)));
    }
  },

  // Approvals live under access requests, so the work item list is empty unless a client adds items.
  "GET /work-items": (ctx) => ctx.page(ctx.collection("/work-items").all()),
  "GET /work-items/completed": () => [],
  "GET /work-items/count": (ctx) => ({ count: ctx.collection("/work-items").size }),
  "GET /work-items/completed/count": () => ({ count: 0 }),
  "GET /work-items/summary": (ctx) => ({ open: ctx.collection("/work-items").size, completed: 0, total: ctx.collection("/work-items").size }),

  "GET /managed-clients/{}/status": (ctx) => {
    const client = ctx.item("/managed-clients");
    return { body: { id: client.id, clusterId: client.clusterId, alertKey: "", internal_ip: client.ipAddress ?? "10.0.0.10", hostname: client.name }, status: "NORMAL", type: client.type ?? "VA", timestamp: ctx.now() };
  },
  "GET /tenant": (ctx) => {
    const { config, tenantId } = ctx.emulator;
    return { id: tenantId, name: config.org, fullName: `${config.org} (emulated)`, pod: config.pod, region: "local", description: "A tenant of the SailPoint emulator", products: [{ productName: "idn", url: null, productTenantId: tenantId, productRegion: "local", productRight: null, apiUrl: null, licenses: [], attributes: {}, zone: "local", status: "active", statusDateTime: ctx.now(), reason: "", notes: "", dateCreated: null, lastUpdated: null, orgType: "development" }] };
  },
};
