import { dateMath } from "./dates.ts";
import { badRequest } from "./errors.ts";
import { compare, lookup } from "./filter.ts";
import type { Json } from "./schema.ts";
import type { Obj } from "./store.ts";

/**
 * SailPoint search queries: `attributes.department:Finance AND NOT (inactive:true OR name:a*)`.
 * Terms without an operator between them are joined by OR, and matching ignores case.
 * https://documentation.sailpoint.com/saas/help/search/building-query.html
 */
export type Matcher = (doc: Obj) => boolean;

type Token = { kind: "and" | "or" | "not" | "(" | ")" } | { kind: "nested"; name: string } | { kind: "term"; field?: string; value: Value };
type Value =
  | { type: "word"; text: string }
  | { type: "phrase"; text: string }
  | { type: "regex"; source: string }
  | { type: "range"; from?: string; to?: string; open: boolean; openEnd: boolean };

function tokenize(query: string): Token[] {
  const tokens: Token[] = [];
  let rest = query;
  const eat = (pattern: RegExp): RegExpExecArray | undefined => {
    const m = pattern.exec(rest);
    if (m) rest = rest.slice(m[0].length);
    return m ?? undefined;
  };
  const value = (): Value => {
    let m = eat(/^"((?:[^"\\]|\\.)*)"/);
    if (m) return { type: "phrase", text: m[1]!.replace(/\\(.)/g, "$1") };
    m = eat(/^\/((?:[^/\\]|\\.)*)\//);
    if (m) return { type: "regex", source: m[1]! };
    m = eat(/^([[{])\s*(\S+)\s+TO\s+([^\s\]}]+)\s*([\]}])/);
    if (m) {
      const limit = (s: string) => (s === "*" ? {} : { value: s.replace(/^"|"$/g, "") });
      const [from, to] = [limit(m[2]!), limit(m[3]!)];
      return { type: "range", ...("value" in from && { from: from.value }), ...("value" in to && { to: to.value }), open: m[1] === "{", openEnd: m[4] === "}" };
    }
    m = eat(/^(>=|=>|<=|=<|>|<)\s*"?([^\s()"]+)"?/);
    if (m) {
      const open = !m[1]!.includes("=");
      return m[1]!.includes(">") ? { type: "range", from: m[2]!, open, openEnd: false } : { type: "range", to: m[2]!, open: false, openEnd: open };
    }
    m = eat(/^((?:\\.|[^\s()"\\])+)/);
    if (!m) throw badRequest(`Invalid search query near: ${rest.slice(0, 30)}`);
    return { type: "word", text: m[1]!.replace(/\\(.)/g, "$1") };
  };

  while ((rest = rest.trimStart())) {
    let m = eat(/^(AND|OR|NOT)(?=[\s(]|$)/);
    if (m) tokens.push({ kind: m[1]!.toLowerCase() as "and" });
    else if (eat(/^&&/)) tokens.push({ kind: "and" });
    else if (eat(/^\|\|/)) tokens.push({ kind: "or" });
    else if (eat(/^[!-](?=\S)/)) tokens.push({ kind: "not" });
    else if (eat(/^\+(?=\S)/)) continue;
    else if ((m = eat(/^[()]/))) tokens.push({ kind: m[0] as "(" });
    else if ((m = eat(/^@(\w+)\s*(?=\()/))) tokens.push({ kind: "nested", name: m[1]! });
    else if ((m = eat(/^((?:\\.|[\w.@-])+):\s*(?=\()/))) {
      // field:(a OR b) applies the field to each term in the group.
      const field = m[1]!;
      let depth = 0;
      let end = 0;
      do {
        if (rest[end] === "(") depth++;
        if (rest[end] === ")") depth--;
        end++;
      } while (depth && end < rest.length);
      const inner = tokenize(rest.slice(1, end - 1));
      rest = rest.slice(end);
      tokens.push({ kind: "(" }, ...inner.map((t) => (t.kind === "term" ? { ...t, field: t.field ?? field } : t)), { kind: ")" });
    } else if ((m = eat(/^((?:\\.|[\w.@-])+):(?=\S)/))) tokens.push({ kind: "term", field: m[1]!.replace(/\\(.)/g, "$1"), value: value() });
    else tokens.push({ kind: "term", value: value() });
  }
  return tokens;
}

export function parseQuery(query: string, time: number, fields?: string[]): Matcher {
  const tokens = tokenize(query);
  let at = 0;
  const or = (): Matcher => {
    let left = and();
    while (tokens[at] && tokens[at]!.kind !== ")") {
      if (tokens[at]!.kind === "or") at++;
      const [a, b] = [left, and()];
      left = (doc) => a(doc) || b(doc);
    }
    return left;
  };
  const and = (): Matcher => {
    let left = unary();
    while (tokens[at]?.kind === "and") {
      at++;
      const [a, b] = [left, unary()];
      left = (doc) => a(doc) && b(doc);
    }
    return left;
  };
  const group = (): Matcher => {
    if (tokens[at++]?.kind !== "(") throw badRequest(`Invalid search query: ${query}`);
    const inner = or();
    if (tokens[at++]?.kind !== ")") throw badRequest(`Invalid search query, missing ")": ${query}`);
    return inner;
  };
  const unary = (): Matcher => {
    const token = tokens[at];
    switch (token?.kind) {
      case "not": {
        at++;
        const inner = unary();
        return (doc) => !inner(doc);
      }
      case "(":
        return group();
      case "nested": {
        at++;
        const inner = group();
        return (doc) => ([] as Obj[]).concat(doc[token.name] ?? []).some((child) => inner({ ...child, [token.name]: child }));
      }
      case "term":
        at++;
        return term(token.field, token.value, time, fields);
      default:
        throw badRequest(`Invalid search query: ${query}`);
    }
  };
  if (!tokens.length) return () => true;
  const matcher = or();
  if (at < tokens.length) throw badRequest(`Invalid search query: ${query}`);
  return matcher;
}

const values = (doc: Obj, field: string): Json[] => ([] as Json[]).concat(lookup(doc, field) ?? []);

/** Unfielded terms look at every text on the document, up to one level into objects and lists. */
function everything(value: Json, depth = 0): Json[] {
  if (value === null || typeof value !== "object") return [value];
  if (depth > 2) return [];
  return Object.values(value).flatMap((v) => everything(v, depth + 1));
}

function term(field: string | undefined, value: Value, time: number, fields?: string[]): Matcher {
  if (field === "_exists_" && value.type !== "range" && value.type !== "regex") return (doc) => values(doc, value.text).some((v) => v !== null && v !== "");
  if (!field && value.type === "word" && value.text === "*") return () => true;
  const exact = field?.endsWith(".exact") ?? false;
  const name = exact ? field!.slice(0, -6) : field;
  const test = tester(value, exact, time);
  if (name) return (doc) => values(doc, name).some(test);
  if (fields?.length) return (doc) => fields.some((f) => values(doc, f).some(test));
  return (doc) => everything(doc).some(test);
}

function tester(value: Value, exact: boolean, time: number): (v: Json) => boolean {
  if (value.type === "range") {
    const bound = (s: string | undefined) => (s?.startsWith("now") ? dateMath(new Date(time), s).toISOString() : s);
    const [from, to] = [bound(value.from), bound(value.to)];
    return (v) => {
      if (v === null || v === undefined) return false;
      if (from !== undefined) {
        const c = compare(v, from);
        if (Number.isNaN(c) || c < 0 || (value.open && c === 0)) return false;
      }
      if (to !== undefined) {
        const c = compare(v, to);
        if (Number.isNaN(c) || c > 0 || (value.openEnd && c === 0)) return false;
      }
      return true;
    };
  }
  const flags = exact ? "" : "i";
  if (value.type === "regex") {
    let pattern: RegExp;
    try {
      pattern = new RegExp(`^(?:${value.source})$`, flags);
    } catch {
      throw badRequest(`Invalid regular expression in search query: ${value.source}`);
    }
    return (v) => pattern.test(String(v));
  }
  const wild = value.type === "word" && /[*?]/.test(value.text);
  const body = value.text.replace(/[.+^${}()|[\]\\*?]/g, (c) => (wild && c === "*" ? ".*" : wild && c === "?" ? "." : `\\${c}`));
  const whole = new RegExp(`^${body}$`, `${flags}s`);
  if (exact) return (v) => whole.test(String(v));
  // Text is indexed by word, so `title:engineer` matches "Senior Engineer".
  const words = new RegExp(`(?:^|[^\\p{L}\\p{N}])${wild ? body.replaceAll(".*", "[\\p{L}\\p{N}]*") : body}(?:$|[^\\p{L}\\p{N}])`, "iu");
  return (v) => v !== null && v !== undefined && (whole.test(String(v)) || (typeof v === "string" && words.test(v)));
}

/** The parts of the Elasticsearch query DSL that people send with `queryType: DSL`. */
export function dslMatcher(dsl: Json, time: number): Matcher {
  const entries = Object.entries<Json>(dsl ?? {});
  if (entries.length !== 1) throw badRequest("queryDsl must hold exactly one query.");
  const [kind, spec] = entries[0]!;
  const one = (): [string, Json] => Object.entries<Json>(spec)[0]!;
  const list = (v: Json): Matcher[] => ([] as Json[]).concat(v ?? []).map((q) => dslMatcher(q, time));
  const literal = (v: Json, key: string) => (v !== null && typeof v === "object" ? (v.value ?? v[key]) : v);
  switch (kind) {
    case "match_all":
      return () => true;
    case "match":
    case "match_phrase":
    case "term": {
      const [field, v] = one();
      const text = String(literal(v, "query"));
      const tests = (kind === "match" ? text.split(/\s+/) : [text]).map((t) => tester({ type: "phrase", text: t }, false, time));
      return (doc) => values(doc, field.replace(/\.exact$/, "")).some((x) => tests.some((test) => test(x)));
    }
    case "terms": {
      const [field, wanted] = one();
      return (doc) => values(doc, field.replace(/\.exact$/, "")).some((x) => (wanted as Json[]).some((w) => String(w).toLowerCase() === String(x).toLowerCase()));
    }
    case "prefix":
    case "wildcard": {
      const [field, v] = one();
      const text = String(literal(v, "wildcard")) + (kind === "prefix" ? "*" : "");
      return term(field.replace(/\.exact$/, ""), { type: "word", text }, time);
    }
    case "exists":
      return (doc) => values(doc, spec.field).some((v) => v !== null);
    case "range": {
      const [field, r] = one();
      const [from, to] = [r.gte ?? r.gt, r.lte ?? r.lt];
      return term(field, { type: "range", ...(from !== undefined && { from: String(from) }), ...(to !== undefined && { to: String(to) }), open: r.gt !== undefined, openEnd: r.lt !== undefined }, time);
    }
    case "query_string":
      return parseQuery(spec.query, time, spec.fields);
    case "nested":
      return (doc) => ([] as Obj[]).concat(doc[spec.path] ?? []).some((child) => dslMatcher(spec.query, time)({ ...child, [spec.path]: child }));
    case "bool": {
      const [must, should, not] = [[...list(spec.must), ...list(spec.filter)], list(spec.should), list(spec.must_not)];
      return (doc) => must.every((m) => m(doc)) && !not.some((m) => m(doc)) && (!should.length || must.length > 0 || should.some((m) => m(doc)));
    }
    default:
      throw badRequest(`The emulator does not support the "${kind}" query in queryDsl.`);
  }
}

/** Builds the matcher for a whole search request body. */
export function searchMatcher(body: Obj, time: number): Matcher {
  const matchers: Matcher[] = [];
  const type = body.queryType ?? "SAILPOINT";
  if (type === "DSL") matchers.push(dslMatcher(body.queryDsl, time));
  else if (type === "TEXT") {
    const { terms = [], fields = [], matchAny = false, contains = false } = body.textQuery ?? {};
    const one = (t: string): Matcher => (doc) =>
      (fields as string[]).some((f) => values(doc, f).some((v) => (contains ? String(v).toLowerCase().includes(t.toLowerCase()) : tester({ type: "phrase", text: t }, false, time)(v))));
    const all = (terms as string[]).map(one);
    matchers.push((doc) => (matchAny ? all.some((m) => m(doc)) : all.every((m) => m(doc))));
  } else if (type === "TYPEAHEAD") {
    const { query = "", field = "name", nestedType } = body.typeAheadQuery ?? {};
    const path = nestedType && !field.startsWith(`${nestedType}.`) ? `${nestedType}.${field}` : field;
    matchers.push((doc) => values(doc, path).some((v) => String(v).toLowerCase().split(/\s+/).some((w) => w.startsWith(query.toLowerCase())) || String(v).toLowerCase().startsWith(query.toLowerCase())));
  } else matchers.push(parseQuery(body.query?.query ?? "*", time, body.query?.fields));

  for (const [field, filter] of Object.entries<Json>(body.filters ?? {})) {
    let test: Matcher;
    if (filter.type === "EXISTS") test = (doc) => values(doc, field).some((v) => v !== null);
    else if (filter.type === "RANGE") {
      const { lower, upper } = filter.range ?? {};
      test = term(field, { type: "range", ...(lower && { from: String(lower.value) }), ...(upper && { to: String(upper.value) }), open: lower?.inclusive === false, openEnd: upper?.inclusive === false }, time);
    } else test = (doc) => values(doc, field).some((v) => (filter.terms ?? []).some((t: Json) => String(t).toLowerCase() === String(v).toLowerCase()));
    matchers.push(filter.exclude ? (doc) => !test(doc) : test);
  }
  return (doc) => matchers.every((m) => m(doc));
}

/** Runs SailPoint aggregations (`bucket`, `metric`, `filter`, `nested`) or their DSL counterparts. */
export function aggregate(body: Obj, docs: Obj[], time: number): Json {
  return body.aggregationsDsl || body.aggregationType === "DSL" ? dslAggregations(body.aggregationsDsl ?? {}, docs, time) : sailpointAggregation(body.aggregations ?? {}, docs);
}

const unique = (docs: Obj[], field: string) => new Set(docs.flatMap((d) => values(d, field)).map(String)).size;

function buckets(docs: Obj[], field: string, size: number, min: number, sub?: (docs: Obj[]) => Json): Json {
  const groups = new Map<string, Obj[]>();
  for (const doc of docs) for (const key of new Set(values(doc, field.replace(/\.exact$/, "")).map(String))) groups.set(key, [...(groups.get(key) ?? []), doc]);
  const sorted = [...groups].filter(([, d]) => d.length >= min).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  return {
    doc_count_error_upper_bound: 0,
    sum_other_doc_count: sorted.slice(size).reduce((n, [, d]) => n + d.length, 0),
    buckets: sorted.slice(0, size).map(([key, d]) => ({ key, doc_count: d.length, ...sub?.(d) })),
  };
}

function metric(docs: Obj[], type: string, field: string): number {
  if (type === "UNIQUE_COUNT") return unique(docs, field);
  const numbers = docs.flatMap((d) => values(d, field));
  if (type === "COUNT") return numbers.length;
  const sorted = numbers.map(Number).filter((n) => !Number.isNaN(n)).sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const middle = sorted.length >> 1;
  const results: Record<string, number | undefined> = {
    SUM: sum,
    AVG: sorted.length ? sum / sorted.length : 0,
    MIN: sorted[0],
    MAX: sorted.at(-1),
    MEDIAN: sorted.length % 2 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2,
  };
  if (!(type in results)) throw badRequest(`Unknown metric type "${type}".`);
  return results[type] ?? 0;
}

function sailpointAggregation(spec: Obj, docs: Obj[]): Json {
  if (!Object.keys(spec).length) return {};
  const sub = spec.subAggregation ? (d: Obj[]) => sailpointAggregation(spec.subAggregation, d) : undefined;
  if (spec.nested) {
    const { name, type } = spec.nested;
    const { nested: _, ...inner } = spec;
    const children = docs.flatMap((d) => values(d, type)).map((child) => ({ ...child, [type]: child }));
    return { [name]: { doc_count: children.length, ...sailpointAggregation(inner, children) } };
  }
  if (spec.filter) {
    const { filter, ...inner } = spec;
    const kept = docs.filter((d) => values(d, filter.field).some((v) => String(v).toLowerCase() === String(filter.value).toLowerCase()));
    return { [filter.name]: { doc_count: kept.length, ...sailpointAggregation(inner, kept) } };
  }
  if (spec.bucket) {
    const { name, field, size = 10, minDocCount = 1 } = spec.bucket;
    return { [name]: buckets(docs, field, size, minDocCount, sub) };
  }
  if (spec.metric) return { [spec.metric.name]: { value: metric(docs, spec.metric.type ?? "UNIQUE_COUNT", spec.metric.field) } };
  return sub ? sub(docs) : {};
}

function dslAggregations(spec: Obj, docs: Obj[], time: number): Json {
  return Object.fromEntries(
    Object.entries<Obj>(spec).map(([name, agg]) => {
      const nested = agg.aggs ?? agg.aggregations;
      const sub = nested ? (d: Obj[]) => dslAggregations(nested, d, time) : undefined;
      const kind = Object.keys(agg).find((k) => k !== "aggs" && k !== "aggregations");
      const options = agg[kind ?? ""] ?? {};
      switch (kind) {
        case "terms":
          return [name, buckets(docs, options.field, options.size ?? 10, options.min_doc_count ?? 1, sub)];
        case "cardinality":
          return [name, { value: unique(docs, options.field) }];
        case "value_count":
          return [name, { value: metric(docs, "COUNT", options.field) }];
        case "avg":
        case "sum":
        case "min":
        case "max":
          return [name, { value: metric(docs, kind.toUpperCase(), options.field) }];
        case "filter": {
          const kept = docs.filter(dslMatcher(options, time));
          return [name, { doc_count: kept.length, ...sub?.(kept) }];
        }
        case "nested": {
          const children = docs.flatMap((d) => values(d, options.path)).map((c) => ({ ...c, [options.path]: c }));
          return [name, { doc_count: children.length, ...sub?.(children) }];
        }
        default:
          throw badRequest(`The emulator does not support the "${kind}" aggregation.`);
      }
    }),
  );
}
