import type { Context } from "./context.ts";
import { type Router, blankPath, unversioned } from "./router.ts";
import type { Json } from "./schema.ts";

/**
 * A handler from outside the emulator. What it returns is the answer. `next` does what the emulator
 * would have done without it, and returns that answer: its body, or a `Reply`.
 */
export type CustomHandler = (ctx: Context, next: () => Json) => Json;
/** By `METHOD /path` without the API version: `POST /roles`, `GET /roles/{id}`. */
export type CustomHandlers = Record<string, CustomHandler>;

/** Gives the handlers the names that the router uses, and refuses those that would never be called. */
export function customHandlers(handlers: CustomHandlers, router: Router): Map<string, CustomHandler> {
  const known = new Map<string, CustomHandler>();
  for (const [name, handler] of Object.entries(handlers)) {
    const fail = (why: string) => new Error(`The handler "${name}" cannot be used. ${why}`);
    if (typeof handler !== "function") throw fail("It is not a function.");
    const [, method, path] = /^([A-Z]+) (\/\S*)$/.exec(name) ?? [];
    if (!method || !path) throw fail('Name it like "GET /roles/{id}".');
    const route = blankPath(path);
    const key = `${method} ${route}`;
    if (!router.routes.has(key)) {
      const plain = `${method} ${unversioned(route)}`;
      if (router.routes.has(plain)) throw fail(`Leave the API version out, because one handler serves all versions: "${plain}".`);
      const methods = [...router.routes.keys()].filter((k) => k.slice(k.indexOf(" ") + 1) === route).map((k) => k.split(" ")[0]);
      throw fail(methods.length ? `SailPoint's API has only ${methods.join(", ")} there.` : "SailPoint's API has no such operation.");
    }
    if (known.has(key)) throw fail("There is another one for the same operation.");
    known.set(key, handler);
  }
  return known;
}

/** Runs one. Nothing in the emulator waits, so a promise would reach the client as an empty object. */
export function runCustom(key: string, handler: CustomHandler, ctx: Context, next: () => Json): Json {
  const answer = handler(ctx, next);
  if (typeof answer?.then !== "function") return answer;
  // Its own failure would otherwise end the program, and hide the message below.
  answer.then(undefined, () => {});
  throw new Error(`The handler "${key}" returned a promise. Handlers must answer at once, so it cannot be async.`);
}
