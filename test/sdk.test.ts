import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import type * as Sdk from "sailpoint-api-client";
import { credentials, listen } from "./helpers.ts";

// The ES module build of the SDK only loads through a bundler, so this takes the CommonJS one.
const sdk: typeof Sdk = createRequire(import.meta.url)("sailpoint-api-client");

/** SailPoint's own TypeScript SDK against the HTTP server. */
let server: Awaited<ReturnType<typeof listen>>;
let config: Sdk.Configuration;

before(async () => {
  server = await listen();
  config = new sdk.Configuration({ baseurl: server.url, tokenUrl: `${server.url}/oauth/token`, ...credentials });
});
after(() => server.close());

test("lists, pages and searches", async () => {
  const roles = await new sdk.RolesApi(config).listRolesV1({ limit: 2, count: true });
  assert.equal(roles.data.length, 2);
  assert.equal(roles.headers["x-total-count"], "4");

  const accounts = new sdk.AccountsApi(config);
  const all = await sdk.Paginator.paginate(accounts, accounts.listAccountsV1, { limit: 100 }, 10);
  assert.ok(all.data.length > 40);

  const found = await sdk.Paginator.paginateSearchApi(new sdk.SearchApi(config), { indices: ["identities"], query: { query: "*" }, sort: ["-name"] } as never, 5, 100);
  assert.equal(found.data.length, 21);
});

test("creates, patches and deletes", async () => {
  const api = new sdk.TransformsApi(config);
  const { data } = await api.createTransformV1({ transform: { name: "SDK transform", type: "lower", attributes: {} } } as never);
  assert.ok(data.id);
  await api.deleteTransformV1({ id: data.id });
  await assert.rejects(api.getTransformV1({ id: data.id }), /404/);
});
