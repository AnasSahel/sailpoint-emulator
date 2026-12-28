import { badRequest } from "./errors.ts";
import type { Json } from "./schema.ts";
import type { Obj } from "./store.ts";

const FIXED = new Set(["id", "created", "modified"]);

/** Applies a JSON Patch (RFC 6902) array, or a plain object as a merge. Returns a changed copy. */
export function applyPatch(target: Obj, patch: Json): Obj {
  const out = structuredClone(target);
  if (!Array.isArray(patch)) {
    if (typeof patch !== "object" || patch === null) throw badRequest("The patch body must be a JSON Patch array.");
    return Object.assign(out, patch, target.id === undefined ? {} : { id: target.id });
  }
  for (const step of patch) {
    if (typeof step?.op !== "string" || typeof step.path !== "string") throw badRequest('Each patch operation needs "op" and "path".');
    const parts = split(step.path);
    if (step.op !== "test" && FIXED.has(parts[0]!)) throw badRequest(`The field "${parts[0]}" cannot be changed.`);
    switch (step.op.toLowerCase()) {
      case "add":
        write(out, parts, step.value, true, step.path);
        break;
      case "replace":
        write(out, parts, step.value, false, step.path);
        break;
      case "remove":
        erase(out, parts, step.path);
        break;
      case "copy":
        write(out, parts, structuredClone(read(out, split(step.from ?? ""))), true, step.path);
        break;
      case "move": {
        const from = split(step.from ?? "");
        const value = read(out, from);
        erase(out, from, step.from);
        write(out, parts, value, true, step.path);
        break;
      }
      case "test":
        if (JSON.stringify(read(out, parts)) !== JSON.stringify(step.value)) throw badRequest(`Patch test failed at ${step.path}.`);
        break;
      default:
        throw badRequest(`Unknown patch operation "${step.op}".`);
    }
  }
  return out;
}

// SailPoint also accepts paths without the leading slash.
const split = (path: string) => path.replace(/^\//, "").split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
const own = (at: Json, key: string) => (at !== null && typeof at === "object" && Object.hasOwn(at, key) ? at[key] : undefined);
const read = (root: Json, parts: string[]) => parts.reduce((at, key) => own(at, key), root);

function parent(root: Json, parts: string[], path: string, create: boolean): Json {
  let at = root;
  for (const key of parts.slice(0, -1)) {
    let next = own(at, key);
    if (next === undefined || next === null) {
      if (!create || key === "__proto__") throw badRequest(`Patch path not found: ${path}`);
      next = at[key] = {};
    }
    at = next;
  }
  if (typeof at !== "object" || parts.at(-1) === "__proto__") throw badRequest(`Patch path not found: ${path}`);
  return at;
}

function write(root: Json, parts: string[], value: Json, insert: boolean, path: string): void {
  const at = parent(root, parts, path, true);
  const key = parts.at(-1)!;
  if (!Array.isArray(at)) {
    // SailPoint appends when "add" targets an existing list with "/list/-"; here the list does not exist yet.
    if (key === "-") throw badRequest(`Patch path is not a list: ${path}`);
    at[key] = value;
    return;
  }
  const index = key === "-" ? at.length : Number(key);
  if (!Number.isInteger(index) || index < 0 || index > at.length) throw badRequest(`Patch index out of range: ${path}`);
  at.splice(index, insert ? 0 : 1, value);
}

function erase(root: Json, parts: string[], path: string): void {
  const at = parent(root, parts, path, false);
  const key = parts.at(-1)!;
  if (Array.isArray(at) ? Number(key) >= at.length || !/^\d+$/.test(key) : !Object.hasOwn(at, key)) {
    throw badRequest(`Patch path not found: ${path}`);
  }
  if (Array.isArray(at)) at.splice(Number(key), 1);
  else delete at[key];
}
