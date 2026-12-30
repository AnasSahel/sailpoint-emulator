import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";
import type * as Sdk from "sailpoint-api-client";
import { type CustomHandlers, badRequest, startEmulator } from "sailpoint-emulator";

// The ES module build of the SDK only loads through a bundler, so this takes the CommonJS one.
const sdk: typeof Sdk = createRequire(import.meta.url)("sailpoint-api-client");

const handlers: CustomHandlers = {
  // Not supported by the emulator.
  "POST /set-password": (ctx) => {
    const account = ctx.require("/accounts", ctx.body.accountId);
    ctx.collection("/accounts").update(account, { _password: ctx.body.encryptedPassword });
    return { requestId: account.id, state: "IN_PROGRESS" };
  },
  // Supported, with one more rule.
  "POST /roles": (ctx, next) => {
    if (!ctx.body.description) throw badRequest("A description is required.");
    return next();
  },
};

const tenant = await startEmulator({ handlers });
const config = new sdk.Configuration({ baseurl: tenant.url, tokenUrl: `${tenant.url}/oauth/token`, clientId: tenant.clientId, clientSecret: tenant.clientSecret });
beforeEach(() => tenant.reset());
after(() => tenant.close());

test("sets a password", async () => {
  const { data: [account] } = await new sdk.AccountsApi(config).listAccountsV1({ limit: 1 });
  const { data } = await new sdk.PasswordManagementApi(config).setPasswordV1({ passwordChangeRequest: { identityId: account!.identityId!, accountId: account!.id!, sourceId: account!.sourceId!, encryptedPassword: "eA==", publicKeyId: "k" } });
  assert.equal(data.state, "IN_PROGRESS");
  assert.equal(tenant.emulator.store.collection("/accounts").get(account!.id!)!._password, "eA==");
});

test("asks for a description on a role", async () => {
  const api = new sdk.RolesApi(config);
  const owner = { type: "IDENTITY", id: tenant.emulator.adminId } as const;
  await assert.rejects(api.createRoleV1({ role: { name: "R", owner } }), /400/);
  assert.equal((await api.createRoleV1({ role: { name: "R", description: "d", owner } })).status, 201);
});
