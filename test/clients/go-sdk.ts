import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listen, run } from "../helpers.ts";

/** Needs Go. */
test("the Go SDK accepts every answer", async () => {
  const binary = join(mkdtempSync(join(tmpdir(), "go-sdk-")), "check");
  await run("go", ["build", "-o", binary, "."], { cwd: new URL("go-sdk/", import.meta.url).pathname });
  const server = await listen();
  try {
    await run(binary, [], { env: server.env });
  } finally {
    server.close();
  }
});
