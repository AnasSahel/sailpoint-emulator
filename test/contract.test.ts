import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CLIENT_ID, DEFAULT_CLIENT_SECRET } from "../src/auth.ts";
import { type Operation, loadCatalog } from "../src/catalog.ts";
import { Emulator } from "../src/emulator.ts";
import { handlers } from "../src/handlers/index.ts";
import { bundledCompanies } from "../src/pack.ts";
import { routeOf } from "../src/router.ts";
import type { Json } from "../src/schema.ts";

/**
 * Calls every operation in SailPoint's specs, in all versions, and checks each answer against its schema.
 * A strict client such as the Go SDK fails on a missing field, so this guards every endpoint at once.
 * It runs for every company in packs/, so that a mistake in a company's data shows here too.
 */
const { operations } = loadCatalog();

for (const company of bundledCompanies()) {
  const emulator = new Emulator({ company });
  const authorization = `Bearer ${emulator.auth.token({ grant_type: "client_credentials", client_id: DEFAULT_CLIENT_ID, client_secret: DEFAULT_CLIENT_SECRET }).access_token}`;

  /** Fills path parameters with IDs of things that exist, where the emulator has any. */
  function pathOf(op: Operation): string {
    let route = "";
    const segments = routeOf(op).split("/").slice(1);
    const ids = segments.map((segment) => {
      const id = segment === "{}" ? (emulator.store.collection(route).all()[0]?.id ?? "x1") : undefined;
      route += `/${id ?? segment}`;
      return id;
    }).filter((id) => id !== undefined);
    return op.path.replace(/\{[^}]+\}/g, () => encodeURIComponent(ids.shift()!));
  }

  function call(op: Operation, body: Json) {
    const prefix = op.version === "root" ? "" : `/${op.version}`;
    return emulator.handle({ method: op.method, pathname: prefix + pathOf(op), query: new URLSearchParams(), headers: { authorization }, body });
  }

  function run(ops: Operation[]) {
    const problems: string[] = [];
    let answered = 0;
    for (const op of ops) {
      const name = `${op.version} ${op.method} ${op.path}`;
      const body = op.request?.type.includes("json") ? (op.request.example ?? emulator.schemas.sample(op.request.schema)) : undefined;
      try {
        const response = call(op, structuredClone(body));
        assert.equal(response.operation?.id ?? op.id, op.id, `${name} reached ${response.operation?.id}`);
        if (response.status >= 400) continue;
        answered++;
        if (op.response?.schema === undefined || Buffer.isBuffer(response.body)) continue;
        const errors = response.body === undefined ? (response.status === 204 ? [] : ["no body"]) : emulator.schemas.check(op.response.schema, response.body);
        // Some examples in the specs break their own schema. What goes in wrong may come out wrong.
        if (errors.length && body !== undefined && emulator.schemas.check(op.request!.schema, body).length) continue;
        // The request schema of this one allows values that its response schema forbids.
        if (routeOf(op) === "/sim-integrations") continue;
        if (errors.length) problems.push(`${name}: ${errors.slice(0, 3).join("; ")}`);
        // An empty item means that a handler built something else than what this version describes.
        if (Array.isArray(response.body) && response.body.some((x) => x && typeof x === "object" && !Object.keys(x).length)) problems.push(`${name}: empty items`);
      } catch (error) {
        problems.push(`${name}: ${(error as Error).stack?.split("\n").slice(0, 3).join(" ")}`);
      }
    }
    return { problems, answered };
  }

  test(`${company}: every GET answers with a valid body`, () => {
    const { problems, answered } = run(operations.filter((op) => op.method === "GET"));
    assert.deepEqual(problems, []);
    assert.ok(answered > 1500, `only ${answered} answered`);
  });

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    test(`${company}: no ${method} crashes, and every successful one answers with a valid body`, () => {
      emulator.reset();
      assert.deepEqual(run(operations.filter((op) => op.method === method)).problems, []);
    });
  }

  test(`${company}: a write that has no real effect fails, and says so`, () => {
    emulator.reset();
    // Looking into a collection creates it, so empty ones do not count.
    const state = () => Object.entries(emulator.store.snapshot().collections as Record<string, unknown[]>).filter(([, items]) => items.length);
    const before = structuredClone(state());
    let refused = 0;
    for (const op of operations.filter((o) => o.method !== "GET")) {
      const key = `${op.method} ${routeOf(op)}`;
      if (handlers[key] || emulator.generic.kind(op, routeOf(op)) !== "unsupported") continue;
      const response = call(op, op.request?.type.includes("json") ? {} : undefined);
      // 404 when the path names something that does not exist.
      if (response.status === 404) continue;
      assert.equal(response.status, 501, key);
      assert.equal(response.headers["X-Emulator-Fidelity"], "unsupported", key);
      assert.match(response.body.messages[0].text, /^Not supported by the emulator: .*Nothing was changed/, key);
      refused++;
    }
    assert.ok(refused > 400, `only ${refused} refused`);
    assert.deepEqual(state(), before);
  });

  test(`${company}: no write answers with a sample`, () => {
    emulator.reset();
    for (const op of operations.filter((o) => o.method !== "GET")) {
      const response = call(op, op.request?.type.includes("json") ? structuredClone(op.request.example ?? emulator.schemas.sample(op.request.schema)) : undefined);
      assert.notEqual(response.headers["X-Emulator-Fidelity"], "sample", `${op.version} ${op.method} ${op.path}`);
    }
  });
}
