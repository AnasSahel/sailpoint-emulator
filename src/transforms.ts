import { randomInt, randomUUID } from "node:crypto";
import { dateMath, formatDate, parseDate } from "./dates.ts";
import { parseFilter, sortBy } from "./filter.ts";
import type { Json } from "./schema.ts";
import type { Obj, Store } from "./store.ts";

/**
 * Evaluates transform definitions the way identity processing does. `rule` transforms run BeanShell
 * on the tenant and cannot run here, so they fail with a clear message. The exception is SailPoint's
 * built-in "Cloud Services Deployment Utility" rule.
 * https://developer.sailpoint.com/docs/extensibility/transforms/operations
 */
export interface TransformScope {
  store: Store;
  identity: Obj;
}

export const TRANSFORM_TYPES = new Set([
  "accountAttribute", "base64Decode", "base64Encode", "concat", "conditional", "dateCompare", "dateFormat", "dateMath",
  "decomposeDiacriticalMarks", "displayName", "e164phone", "firstValid",
  "identityAttribute", "indexOf", "iso3166", "lastIndexOf", "leftPad", "lookup", "lower", "normalizeNames",
  "randomAlphaNumeric", "randomNumeric", "reference", "replace", "replaceAll", "rfc5646", "rightPad", "rule", "split",
  "static", "substring", "trim", "upper", "usernameGenerator", "uuid",
]);

const MAX_DEPTH = 50;

export function evaluate(transform: Json, scope: TransformScope, source?: Json, depth = 0): Json {
  if (depth > MAX_DEPTH) throw new Error("Transforms are nested too deeply. Does one reference itself?");
  if (transform === null || typeof transform !== "object") return transform;
  if (!TRANSFORM_TYPES.has(transform.type)) throw new Error(`Unknown transform type "${transform.type}"`);
  const a: Obj = transform.attributes ?? {};
  const run = (value: Json) => evaluate(value, scope, source, depth + 1);
  /** An attribute that may itself be a transform. */
  const arg = (name: string, fallback?: Json) => (a[name] === undefined ? fallback : run(a[name]));
  /** The explicit `input`, or the value the identity profile feeds in. */
  const input = (): Json => (a.input === undefined ? source : run(a.input));
  const text = (): string | null => {
    const value = input();
    return value === undefined || value === null ? null : String(value);
  };
  const map = (change: (value: string) => Json) => {
    const value = text();
    return value === null ? null : change(value);
  };
  const need = (name: string) => {
    if (a[name] === undefined) throw new Error(`The ${transform.type} transform needs the attribute "${name}"`);
    return a[name];
  };

  switch (transform.type as string) {
    case "static": {
      const variables = Object.fromEntries(Object.entries(a).filter(([k]) => k !== "value").map(([k, v]) => [k, run(v)]));
      return velocity(String(need("value")), variables);
    }
    case "accountAttribute":
      return accountAttribute(a, scope);
    case "identityAttribute":
      return scope.identity.attributes?.[need("name")] ?? null;
    case "rule":
      return utilityRule(a, scope, input());
    case "reference": {
      const target = scope.store.collection("/transforms").find((t) => t.name === need("id") || t.id === a.id);
      if (!target) throw new Error(`Referenced transform "${a.id}" does not exist`);
      return evaluate(target, scope, input(), depth + 1);
    }
    case "concat":
      return (need("values") as Json[]).map((v) => run(v) ?? "").join("");
    case "firstValid":
      for (const value of need("values") as Json[]) {
        let result: Json;
        try {
          result = run(value);
        } catch (error) {
          if (String(a.ignoreErrors) !== "true") throw error;
        }
        if (result !== null && result !== undefined && result !== "") return result;
      }
      return null;
    case "conditional": {
      const variables = Object.fromEntries(
        Object.entries(a).filter(([k]) => !["expression", "positiveCondition", "negativeCondition"].includes(k)).map(([k, v]) => [k, run(v)]),
      );
      const sides = String(need("expression")).split(/\s+eq\s+/);
      if (sides.length !== 2) throw new Error('A conditional expression must have the form "ValueA eq ValueB"');
      const [left, right] = sides.map((s) => velocity(s.trim(), variables));
      return velocity(String(left === right ? need("positiveCondition") : need("negativeCondition")), variables);
    }
    case "lookup": {
      const table = need("table");
      const value = text() ?? "";
      if (Object.hasOwn(table, value)) return table[value];
      if (table.default === undefined) throw new Error(`Lookup table has no entry for "${value}" and no default`);
      return table.default;
    }
    case "lower":
      return map((v) => v.toLowerCase());
    case "upper":
      return map((v) => v.toUpperCase());
    case "trim":
      return map((v) => v.trim());
    case "base64Encode":
      return map((v) => Buffer.from(v).toString("base64"));
    case "base64Decode":
      return map((v) => Buffer.from(v, "base64").toString("utf8"));
    case "decomposeDiacriticalMarks":
      return map(plain);
    case "normalizeNames":
      return map(normalizeName);
    case "replace":
      return map((v) => v.replace(regex(need("regex")), javaReplacement(String(arg("replacement", "")))));
    case "replaceAll":
      return map((v) => Object.entries(need("table")).reduce((s, [from, to]) => s.replace(regex(from), javaReplacement(String(to))), v));
    case "indexOf":
      return map((v) => String(v.indexOf(need("substring"))));
    case "lastIndexOf":
      return map((v) => String(v.lastIndexOf(need("substring"))));
    case "leftPad":
      return map((v) => v.padStart(Number(need("length")), a.padding ?? " "));
    case "rightPad":
      return map((v) => v.padEnd(Number(need("length")), a.padding ?? " "));
    case "split":
      return map((v) => {
        const piece = v.split(regex(need("delimiter")))[Number(need("index"))];
        if (piece === undefined && String(a.throws ?? true) !== "false") throw new Error(`Split has no piece at index ${a.index}`);
        return piece ?? null;
      });
    case "substring":
      return map((v) => {
        const at = (name: string, fallback: number) => (a[name] === undefined ? fallback : Number(run(a[name])));
        const begin = at("begin", 0);
        const end = at("end", -1);
        const from = begin === -1 ? 0 : begin + (begin >= 0 ? at("beginOffset", 0) : 0);
        const to = end === -1 ? v.length : end + at("endOffset", 0);
        if (from < 0 || from > v.length || to > v.length || to < from) throw new Error(`Substring ${from}..${to} is out of range for "${v}"`);
        return v.slice(from, to);
      });
    case "e164phone":
      return map((v) => e164(v, a.defaultRegion ?? "US"));
    case "iso3166":
      return map((v) => country(v, a.format ?? "alpha2"));
    case "rfc5646":
      return map((v) => language(v, a.format ?? "alpha2"));
    case "dateFormat":
      return map((v) => formatDate(parseDate(v, a.inputFormat), a.outputFormat));
    case "dateMath": {
      const expression = String(need("expression"));
      const base = expression.trim().startsWith("now") ? new Date(scope.store.clock.time) : parseDate(text() ?? "");
      return formatDate(dateMath(base, expression, String(a.roundUp) === "true"), "yyyy-MM-dd'T'HH:mm'Z'");
    }
    case "dateCompare": {
      const date = (name: string) => {
        const value = arg(name) ?? need(name);
        return value === "now" ? scope.store.clock.time : parseDate(String(value)).getTime();
      };
      const [first, second] = [date("firstDate"), date("secondDate")];
      const tests: Record<string, boolean> = { LT: first < second, LTE: first <= second, GT: first > second, GTE: first >= second };
      const holds = tests[String(need("operator")).toUpperCase()];
      if (holds === undefined) throw new Error(`Unknown dateCompare operator "${a.operator}"`);
      return arg(holds ? "positiveCondition" : "negativeCondition", null);
    }
    case "displayName": {
      const attributes = scope.identity.attributes ?? {};
      return [attributes.preferredName || attributes.firstname, attributes.lastname].filter(Boolean).join(" ");
    }
    case "uuid":
      return randomUUID();
    case "randomNumeric":
      return random("0123456789", Number(a.length ?? 32));
    case "randomAlphaNumeric":
      return random("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", Number(a.length ?? 32));
    case "usernameGenerator":
      return username(a, scope, run);
    default:
      throw new Error(`The emulator cannot run "${transform.type}" transforms`);
  }
}

/** Checks a definition when it is created. Returns the first problem. */
export function transformProblem(transform: Json): string | undefined {
  if (!transform?.name) return "The transform name is required.";
  if (!TRANSFORM_TYPES.has(transform.type)) return `Unknown transform type "${transform.type}".`;
  return undefined;
}

function accountAttribute(a: Obj, { store, identity }: TransformScope): Json {
  const source = store.collection("/sources").find((s) => s.name === a.sourceName || s.id === a.applicationId || (a.applicationName && s.connectorAttributes?.cloudDisplayName === a.applicationName));
  if (!source) throw new Error(`Source "${a.sourceName ?? a.applicationName ?? a.applicationId}" does not exist`);
  let accounts = store.collection("/accounts").all().filter((x) => x.identityId === identity.id && x.sourceId === source.id);
  if (a.accountPropertyFilter) {
    // The property filter uses the same operators as the API filters, written like Java.
    const filter = String(a.accountPropertyFilter).replaceAll("==", " eq ").replaceAll("!=", " ne ").replaceAll("&&", " and ").replaceAll("||", " or ").replace(/^\((.*)\)$/s, "$1");
    accounts = accounts.filter(parseFilter(filter));
  }
  const order = a.accountSortAttribute ?? "created";
  accounts = sortBy(accounts, [`${String(a.accountSortDescending) === "true" ? "-" : ""}${order}`]);
  const values = accounts.map((x) => x.attributes?.[a.attributeName]);
  return (String(a.accountReturnFirstLink) === "true" ? values[0] : values.find((v) => v !== undefined && v !== null && v !== "")) ?? null;
}

/** The operations that SailPoint ships as a rule in every tenant. */
function utilityRule(a: Obj, { store, identity }: TransformScope, source: Json): Json {
  if (a.name !== "Cloud Services Deployment Utility") throw new Error(`The emulator cannot run the rule "${a.name}": rules are BeanShell code`);
  switch (a.operation) {
    case "getEndOfString": {
      const count = Number(a.numChars);
      return typeof source !== "string" || source.length < count ? null : source.slice(-count);
    }
    case "getReferenceIdentityAttribute": {
      const id = a.uid === "manager" ? identity.managerRef?.id : a.uid;
      return (id && store.collection("/identities").get(id)?.attributes?.[a.attributeName]) ?? null;
    }
    case "generateRandomString": {
      const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
      const alphabet = letters + (a.includeNumbers === "true" ? "0123456789" : "") + (a.includeSpecialChars === "true" ? "!@#$%^&*" : "");
      return random(alphabet, Number(a.length));
    }
    default:
      throw new Error(`Unknown utility operation "${a.operation}"`);
  }
}

function username(a: Obj, { store, identity }: TransformScope, run: (v: Json) => Json): string {
  const variables = Object.fromEntries(Object.entries(a).filter(([k]) => !["patterns", "sourceCheck"].includes(k)).map(([k, v]) => [k, run(v)]));
  const taken = new Set(store.collection("/identities").all().filter((i) => i.id !== identity.id).map((i) => String(i.alias).toLowerCase()));
  for (const pattern of (a.patterns ?? []) as string[]) {
    const tries = pattern.includes("${uniqueCounter}") ? 100 : 1;
    for (let counter = 1; counter <= tries; counter++) {
      const candidate = velocity(pattern, { ...variables, uniqueCounter: counter });
      if (candidate && !taken.has(candidate.toLowerCase())) return candidate;
    }
  }
  throw new Error("No username pattern gave a unique value");
}

/** Variable substitution only. Velocity directives (#if, #set) need a real Velocity engine. */
function velocity(template: string, variables: Obj): string {
  if (/#(if|set|foreach|else|end)\b/.test(template)) throw new Error("The emulator does not support Velocity directives such as #if in transforms");
  return template.replace(/\$!?(?:\{(\w+)\}|(\w+))/g, (whole, braced, bare) => {
    const value = variables[braced ?? bare];
    return value === undefined || value === null ? whole : String(value);
  });
}

function regex(pattern: string): RegExp {
  // Java allows an inline (?i) at the start, JavaScript wants a flag.
  const insensitive = pattern.startsWith("(?i)");
  try {
    return new RegExp(insensitive ? pattern.slice(4) : pattern, insensitive ? "gi" : "g");
  } catch {
    throw new Error(`Invalid regular expression "${pattern}"`);
  }
}

// In Java `$1` is a group and `\$` a literal dollar; in JavaScript a literal dollar is `$$`.
const javaReplacement = (value: string) => value.replace(/\\(.)/g, (_, c) => (c === "$" ? "$$$$" : c));

const plain = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "");
const random = (alphabet: string, length: number) => {
  if (!(length > 0 && length <= 450)) throw new Error("length must be between 1 and 450");
  return Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join("");
};

function normalizeName(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/(^|[\s'-])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase())
    .replace(/\bMc(\p{L})/gu, (_, letter) => `Mc${letter.toUpperCase()}`)
    .replace(/(?<=\s)(Von|Van|De|Del|Der|Den|Di|Du|Da|La|Le)(?=\s)/g, (particle) => particle.toLowerCase())
    .replace(/\b(Ii|Iii|Iv|Vi)$/, (numeral) => numeral.toUpperCase());
}

const DIAL: Record<string, string> = { US: "1", CA: "1", GB: "44", FR: "33", DE: "49", ES: "34", IT: "39", BE: "32", CH: "41", NL: "31", IN: "91", AU: "61", JP: "81", BR: "55", MX: "52", MA: "212", PT: "351", IE: "353", SE: "46", PL: "48" };

function e164(value: string, region: string): string {
  const digits = value.replace(/\D/g, "");
  if (value.trim().startsWith("+")) return `+${digits}`;
  const code = DIAL[region.toUpperCase()];
  if (!code) throw new Error(`The emulator does not know the dial code of region "${region}"`);
  if (code === "1") {
    if (digits.length === 10) return `+1${digits}`;
    if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
    throw new Error(`"${value}" is not a valid ${region} phone number`);
  }
  return `+${code}${code === "39" ? digits : digits.replace(/^0/, "")}`;
}

const REGIONS = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
const LANGUAGES = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });

/** Finds a two-letter code by its English name, by trying every pair of letters. */
function codeOf(names: Intl.DisplayNames, name: string, upper: boolean): string | undefined {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  for (const x of letters) {
    for (const y of letters) {
      const code = upper ? (x + y).toUpperCase() : x + y;
      if (names.of(code)?.toLowerCase() === name.toLowerCase()) return code;
    }
  }
  return undefined;
}

function country(value: string, format: string): string | null {
  if (format !== "alpha2") throw new Error(`The emulator supports only the alpha2 format for iso3166, not "${format}"`);
  return /^[A-Za-z]{2}$/.test(value) && REGIONS.of(value.toUpperCase()) ? value.toUpperCase() : (codeOf(REGIONS, value, true) ?? null);
}

function language(value: string, format: string): string | null {
  if (format !== "alpha2") throw new Error(`The emulator supports only the alpha2 format for rfc5646, not "${format}"`);
  return /^[A-Za-z]{2}$/.test(value) && LANGUAGES.of(value.toLowerCase()) ? value.toLowerCase() : (codeOf(LANGUAGES, value, false) ?? null);
}
