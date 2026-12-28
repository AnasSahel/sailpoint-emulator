import { badRequest } from "./errors.ts";
import type { Json } from "./schema.ts";
import type { Obj } from "./store.ts";

/**
 * The standard collection parameters: `filters=name sw "A" and (enabled eq true or id in ("1","2"))`
 * and `sorters=name,-created`.
 * https://developer.sailpoint.com/docs/api/standard-collection-parameters
 */
export type Predicate = (item: Obj) => boolean;
export type Lookup = (item: Obj, path: string) => Json;

type Token = { kind: "word" | "string" | "punct"; text: string };

const OPERATORS = new Set(["eq", "ne", "co", "sw", "ew", "gt", "ge", "lt", "le", "in", "pr", "ca", "isnull"]);

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /\s*(?:"((?:[^"\\]|\\.)*)"|([(),])|([^\s(),"]+))/gy;
  let end = 0;
  for (let m = pattern.exec(input); m; m = pattern.exec(input)) {
    end = pattern.lastIndex;
    if (m[1] !== undefined) tokens.push({ kind: "string", text: m[1].replace(/\\(.)/g, "$1") });
    else if (m[2]) tokens.push({ kind: "punct", text: m[2] });
    else tokens.push({ kind: "word", text: m[3]! });
  }
  if (input.slice(end).trim()) throw badRequest(`Invalid filter syntax near: ${input.slice(end).trim()}`);
  return tokens;
}

/** Reads `a.b.c`, looking inside arrays and falling back to `attributes`. */
export const lookup: Lookup = (item, path) => {
  const direct = dig(item, path.split("."));
  return direct === undefined && item.attributes ? dig(item.attributes, path.split(".")) : direct;
};

function dig(value: Json, parts: string[]): Json {
  if (value === undefined || value === null || parts.length === 0) return value;
  if (Array.isArray(value)) return value.flatMap((v) => dig(v, parts) ?? []);
  const whole = value[parts.join(".")];
  return whole !== undefined ? whole : dig(value[parts[0]!], parts.slice(1));
}

const fold = (v: Json) => (typeof v === "string" ? v.toLowerCase() : v);

export function compare(a: Json, b: Json): number {
  if (typeof a === "number" && typeof b !== "number") b = Number(b);
  if (typeof a === "string" && typeof b === "string" && /^\d{4}-\d\d-\d\d/.test(a) && /^\d{4}-\d\d-\d\d/.test(b)) {
    return Date.parse(a) - Date.parse(b);
  }
  const [x, y] = [fold(a), fold(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

export function parseFilter(input: string, get: Lookup = lookup): Predicate {
  const tokens = tokenize(input);
  let at = 0;
  const peek = () => tokens[at];
  const isWord = (text: string) => peek()?.kind === "word" && peek()!.text.toLowerCase() === text;
  const isPunct = (text: string) => peek()?.kind === "punct" && peek()!.text === text;
  const take = (what: string): Token => {
    const token = tokens[at++];
    if (!token) throw badRequest(`Invalid filter "${input}": expected ${what} at the end.`);
    return token;
  };
  const close = () => {
    if (take(")").text !== ")") throw badRequest(`Invalid filter "${input}": expected ")".`);
  };
  const literal = (): Json => {
    const token = take("a value");
    if (token.kind === "punct") throw badRequest(`Invalid filter "${input}": unexpected "${token.text}".`);
    if (token.kind === "string") return token.text;
    if (token.text === "true" || token.text === "false") return token.text === "true";
    if (token.text === "null") return null;
    return /^-?\d+(\.\d+)?$/.test(token.text) ? Number(token.text) : token.text;
  };
  const list = (): Json[] => {
    if (!isPunct("(")) return [literal()];
    at++;
    const values = [literal()];
    while (isPunct(",")) {
      at++;
      values.push(literal());
    }
    close();
    return values;
  };

  const or = (): Predicate => {
    let left = and();
    while (isWord("or")) {
      at++;
      const [a, b] = [left, and()];
      left = (item) => a(item) || b(item);
    }
    return left;
  };
  const and = (): Predicate => {
    let left = unary();
    while (isWord("and")) {
      at++;
      const [a, b] = [left, unary()];
      left = (item) => a(item) && b(item);
    }
    return left;
  };
  const unary = (): Predicate => {
    if (isWord("not")) {
      at++;
      const inner = unary();
      return (item) => !inner(item);
    }
    if (isPunct("(")) {
      at++;
      const inner = or();
      close();
      return inner;
    }
    return comparison();
  };
  const comparison = (): Predicate => {
    const field = take("a field name").text;
    const op = take("an operator").text.toLowerCase();
    if (!OPERATORS.has(op)) throw badRequest(`Invalid filter "${input}": unknown operator "${op}".`);
    if (op === "pr") return (item) => present(get(item, field));
    if (op === "isnull") return (item) => !present(get(item, field));
    const values = op === "in" || op === "ca" ? list() : [literal()];
    const any = (item: Obj, test: (v: Json) => boolean) => {
      const v = get(item, field);
      return Array.isArray(v) ? v.some(test) : test(v);
    };
    const same = (v: Json) => values.some((x) => fold(v ?? null) === fold(x) || (v != null && x != null && String(v) === String(x)));
    const text = (v: Json) => String(v ?? "").toLowerCase();
    const wanted = text(values[0]);
    const ordered = (test: (c: number) => boolean) => (item: Obj) => any(item, (v) => v != null && test(compare(v, values[0])));
    switch (op) {
      case "ne":
        return (item) => !any(item, same);
      case "co":
        return (item) => any(item, (v) => text(v).includes(wanted));
      case "sw":
        return (item) => any(item, (v) => text(v).startsWith(wanted));
      case "ew":
        return (item) => any(item, (v) => text(v).endsWith(wanted));
      case "gt":
        return ordered((c) => c > 0);
      case "ge":
        return ordered((c) => c >= 0);
      case "lt":
        return ordered((c) => c < 0);
      case "le":
        return ordered((c) => c <= 0);
      case "ca":
        return (item) => {
          const v = ([] as Json[]).concat(get(item, field) ?? []).map(String);
          return values.every((x) => v.includes(String(x)));
        };
      default:
        return (item) => any(item, same);
    }
  };

  const result = or();
  if (at < tokens.length) throw badRequest(`Invalid filter "${input}": unexpected "${tokens[at]!.text}".`);
  return result;
}

const present = (v: Json) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);

/** Sorts a copy by `name,-created`. */
export function sortBy(items: Obj[], sorters: string[], get: Lookup = lookup): Obj[] {
  const keys = sorters.map((s) => s.trim()).filter(Boolean).map((s) => ({ field: s.replace(/^[-+]/, ""), sign: s.startsWith("-") ? -1 : 1 }));
  return [...items].sort((a, b) => {
    for (const { field, sign } of keys) {
      const [x, y] = [get(a, field), get(b, field)];
      if (x == null || y == null) {
        if (x == null && y == null) continue;
        return x == null ? 1 : -1;
      }
      const order = compare(x, y);
      if (order) return order * sign;
    }
    return 0;
  });
}
