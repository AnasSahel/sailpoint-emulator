import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../helpers.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { devDependencies: versions } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

/** Packs the emulator as npm would publish it, and uses it from a project that knows nothing of this repository. */
test("a project of its own installs, type-checks and extends the emulator", async () => {
  const project = mkdtempSync(join(tmpdir(), "library-"));
  cpSync(join(root, "test/clients/library"), project, { recursive: true });
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "outside", private: true, type: "module" }));
  await run("npm", ["pack", "--pack-destination", project], { cwd: root });
  const archive = readdirSync(project).find((file) => file.endsWith(".tgz"))!;
  const others = ["sailpoint-api-client", "typescript", "@types/node"].map((name) => `${name}@${versions[name]}`);
  await run("npm", ["install", "--no-audit", "--no-fund", `./${archive}`, ...others], { cwd: project });
  await run("npx", ["--no-install", "tsc", "-p", "."], { cwd: project });
  // With this variable of the test runner, a second one skips its files and still succeeds.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  assert.match(await run(process.execPath, ["--test"], { cwd: project, env }), /^\S+ pass 2$/m);
});
