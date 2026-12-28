import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { bundledCompanies } from "../../src/pack.ts";
import { listen, run } from "../helpers.ts";

/** Needs Go. */
const binary = join(mkdtempSync(join(tmpdir(), "go-sdk-")), "check");
before(() => run("go", ["build", "-o", binary, "."], { cwd: new URL("go-sdk/", import.meta.url).pathname }));

for (const company of bundledCompanies()) {
  test(`${company}: the Go SDK accepts every answer`, async () => {
    const server = await listen({ company });
    try {
      await run(binary, [], { env: server.env });
    } finally {
      server.close();
    }
  });
}
