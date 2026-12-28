import type { Operation } from "../catalog.ts";
import { type Context, type Handlers, Reply } from "../context.ts";
import { badRequest } from "../errors.ts";
import { type Obj, uuid } from "../store.ts";

/**
 * The SaaS connector endpoints that `sail connectors` and the VS Code extension use. They are not in
 * SailPoint's public API specs, so these shapes follow the sail CLI's source code.
 */
const CONNECTORS = "/platform-connectors";
const connector = (ctx: Context) => ctx.item(CONNECTORS);
const versions = (id: string) => `${CONNECTORS}/${id}/versions`;
const tags = (id: string) => `${CONNECTORS}/${id}/tags`;

function alias(ctx: Context, id?: string): string {
  const name = ctx.body?.alias;
  if (!name) throw badRequest("alias is required.");
  if (ctx.collection(CONNECTORS).find((c) => c.alias === name && c.id !== id)) throw badRequest(`A connector with the alias "${name}" already exists.`);
  return name;
}

function tagVersion(ctx: Context, connectorId: string): number {
  const version = Number(ctx.body?.activeVersion);
  if (!ctx.collection(versions(connectorId)).find((v) => v.version === version)) throw badRequest(`The connector has no version ${ctx.body?.activeVersion}.`);
  return version;
}

function tag(ctx: Context): Obj {
  const c = connector(ctx);
  return ctx.collection(tags(c.id)).find((t) => t.tagName === ctx.params[1]) ?? ctx.require(tags(c.id), ctx.params[1]!);
}

export const connectorHandlers: Handlers = {
  "GET /platform-connectors": (ctx) => ctx.collection(CONNECTORS).all(),
  "POST /platform-connectors": (ctx) => ctx.collection(CONNECTORS).put({ id: uuid(), alias: alias(ctx) }),
  "GET /platform-connectors/{}": connector,
  "PUT /platform-connectors/{}": (ctx) => {
    const c = connector(ctx);
    return ctx.collection(CONNECTORS).update(c, { alias: alias(ctx, c.id) });
  },
  "DELETE /platform-connectors/{}": (ctx) => {
    const c = connector(ctx);
    ctx.collection(CONNECTORS).delete(c);
    ctx.store.dropUnder(`${CONNECTORS}/${c.id}/`);
    return new Reply(undefined, { status: 204 });
  },
  "GET /platform-connectors/{}/versions": (ctx) => ctx.collection(versions(connector(ctx).id)).all(),
  "POST /platform-connectors/{}/versions": (ctx) => {
    const c = connector(ctx);
    if (!Buffer.isBuffer(ctx.body) || ctx.body.subarray(0, 2).toString() !== "PK") throw badRequest("Send the connector as a zip file.");
    const list = ctx.collection(versions(c.id));
    const version = list.size + 1;
    list.put({ id: String(version), connectorId: c.id, version });
    // SailPoint points the "latest" tag at each new upload.
    const latest = ctx.collection(tags(c.id)).find((t) => t.tagName === "latest");
    if (latest) latest.activeVersion = version;
    else ctx.collection(tags(c.id)).put({ id: uuid(), tagName: "latest", activeVersion: version });
    return { connectorId: c.id, version };
  },
  "GET /platform-connectors/{}/tags": (ctx) => ctx.collection(tags(connector(ctx).id)).all(),
  "POST /platform-connectors/{}/tags": (ctx) => {
    const c = connector(ctx);
    const { tagName } = ctx.body ?? {};
    if (!tagName) throw badRequest("tagName is required.");
    if (ctx.collection(tags(c.id)).find((t) => t.tagName === tagName)) throw badRequest(`The tag "${tagName}" already exists.`);
    return ctx.collection(tags(c.id)).put({ id: uuid(), tagName, activeVersion: tagVersion(ctx, c.id) });
  },
  "GET /platform-connectors/{}/tags/{}": tag,
  "PUT /platform-connectors/{}/tags/{}": (ctx) => {
    const found = tag(ctx);
    return ctx.collection(tags(ctx.params[0]!)).update(found, { activeVersion: tagVersion(ctx, ctx.params[0]!) });
  },
  "GET /connector-instances": (ctx) => ctx.collection("/sources").all().map(instance),
  "PATCH /connector-instances/{}": (ctx) => {
    const source = ctx.item("/sources");
    for (const step of ctx.body as Obj[]) if (/connectorCustomizerId$/.test(step.path)) source._customizer = step.op === "remove" ? null : step.value;
    return instance(ctx.collection("/sources").update(source));
  },
  "POST /platform-logs/query": () => ({ logs: [] }),
  "GET /platform-logs/stats": (ctx) => ({ tenantID: ctx.emulator.tenantId, connectors: ctx.collection(CONNECTORS).all().map((c) => ({ connectorID: c.id, alias: c.alias, stats: [] })) }),
};

const instance = (source: Obj) => ({ id: source.id, name: source.name, connectorCustomizerId: source._customizer ?? null });

const json = { type: "application/json" };
export const connectorOperations: Operation[] = Object.keys(connectorHandlers).map((key) => {
  const [method, route] = key.split(" ") as [string, string];
  const [name, ...rest] = route.slice(1).split("/");
  let index = 0;
  const path = `/${[name, "v1", ...rest.map((s) => (s === "{}" ? `{p${index++}}` : s))].join("/")}`;
  return { version: "root", method, path, id: `sail-cli:${key}`, tag: "SaaS Connectivity", status: 200, response: json };
});
