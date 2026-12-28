import { loadCatalog } from "../src/catalog.ts";
import { Emulator } from "../src/emulator.ts";
import { fixedAnswers, handlers } from "../src/handlers/index.ts";
import { routeOf } from "../src/router.ts";

/** The way an operation is served, from most to least real. */
export const LEVELS = ["rules", "storage", "sample"] as const;
export type Level = (typeof LEVELS)[number];

/**
 * Counts the distinct operations in SailPoint's specs by how the emulator serves them. An operation that
 * exists in several API versions counts once, with the most real of its levels.
 */
export function coverage() {
  const emulator = new Emulator();
  const { operations } = loadCatalog();
  const levels = new Map<string, Level>();
  for (const op of operations) {
    const route = routeOf(op);
    const key = `${op.method} ${route}`;
    const level: Level = fixedAnswers.has(key) ? "sample" : handlers[key] ? "rules" : emulator.generic.kind(op, route) === "sample" ? "sample" : "storage";
    const known = levels.get(key);
    if (!known || LEVELS.indexOf(level) < LEVELS.indexOf(known)) levels.set(key, level);
  }
  const count = (level: Level, write: boolean) => [...levels].filter(([key, l]) => l === level && !key.startsWith("GET ") === write).length;
  return {
    operations: operations.length,
    distinct: levels.size,
    levels: Object.fromEntries(LEVELS.map((l) => [l, { reads: count(l, false), writes: count(l, true) }])) as Record<Level, { reads: number; writes: number }>,
  };
}

if (import.meta.main) console.log(JSON.stringify(coverage(), null, 2));
