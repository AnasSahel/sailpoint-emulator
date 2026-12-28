import { test } from "node:test";
import { listen, run } from "../helpers.ts";

/** Needs `pip install sailpoint`. Set PYTHON to use another interpreter, such as one in a virtualenv. */
test("the Python SDK accepts every answer", async () => {
  const server = await listen();
  try {
    await run(process.env.PYTHON ?? "python3", [new URL("python_sdk.py", import.meta.url).pathname], { env: server.env });
  } finally {
    server.close();
  }
});
