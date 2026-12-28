import { test } from "node:test";
import { bundledCompanies } from "../../src/pack.ts";
import { listen, run } from "../helpers.ts";

/** Needs `pip install sailpoint`. Set PYTHON to use another interpreter, such as one in a virtualenv. */
for (const company of bundledCompanies()) {
  test(`${company}: the Python SDK accepts every answer`, async () => {
    const server = await listen({ company });
    try {
      await run(process.env.PYTHON ?? "python3", [new URL("python_sdk.py", import.meta.url).pathname], { env: server.env });
    } finally {
      server.close();
    }
  });
}
