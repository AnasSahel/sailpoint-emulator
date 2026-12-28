import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv } from "./csv.ts";
import type { Json } from "./schema.ts";
import type { Obj } from "./store.ts";

/**
 * A company, read from a folder of data files. This file reads the folder and checks its form.
 * `seed.ts` turns it into tenant state and checks that the names in it exist.
 */
export interface Pack {
  name: string;
  version: string;
  org: string;
  /** All columns of people.csv. */
  columns: string[];
  people: Person[];
  cluster: { name: string; description: string; appliance: string };
  sources: SourceSpec[];
  accessProfiles: ProfileSpec[];
  roles: RoleSpec[];
  grants: GrantSpec[];
  identityProfiles: IdentityProfileSpec[];
  states: StateSpec[];
  /** Items by API collection, such as `transforms`, as SailPoint's API describes them. */
  objects: Record<string, Obj[]>;
}

export interface Person {
  /** Where the person is in the file, for messages. */
  at: string;
  alias: string;
  firstName: string;
  lastName: string;
  manager: string;
  state: string;
  employeeNumber: string;
  /** The other columns that have a value. They become identity attributes. */
  attributes: Record<string, string>;
}

export interface SourceSpec {
  name: string;
  description?: string;
  type: string;
  connector: string;
  connectionType: "file" | "direct";
  owner: string;
  accountSchema: { identityAttribute: string; displayAttribute: string; attributes: string[] };
  entitlements?: { attribute: string; type: string; values: { name: string; value: string; description: string; privileged?: boolean }[] };
  /** Gives people an account from the start. The attributes are templates, such as `CN={name}`. */
  accounts?: { where?: Record<string, string>; attributes: Record<string, string> };
  /** Accounts that belong to nobody. */
  uncorrelatedAccounts?: { attributes: Record<string, string>; entitlements?: string[] }[];
}

export interface ProfileSpec {
  name: string;
  description: string;
  owner: string;
  source: string;
  entitlements: string[];
  requestable?: boolean;
}

export interface RoleSpec {
  name: string;
  description: string;
  owner: string;
  accessProfiles: string[];
  /** Who gets the role automatically. All criteria must hold. Without them, people request the role. */
  membership?: { attribute: string; operation: string; value: string }[];
  requestable?: boolean;
}

export interface GrantSpec {
  person: string;
  role?: string;
  accessProfile?: string;
  entitlement?: string;
}

export interface IdentityProfileSpec {
  name: string;
  description: string;
  owner: string;
  /** The authoritative source: whoever has an account there gets this profile. */
  source: string;
  priority?: number;
  /** Identity attribute to account attribute. On another source: `{ source, attribute }`. */
  attributes: Record<string, string | { source: string; attribute: string }>;
}

export interface StateSpec {
  name: string;
  technicalName: string;
  identityState: string;
  accounts: "ENABLE" | "DISABLE";
  removeAllAccess?: boolean;
}

/** What is wrong with a company folder or an incident, in words for the person who writes it. */
export class PackError extends Error {}

export const DEFAULT_COMPANY = "acme";
const FORMAT = 1;
const BUNDLED = fileURLToPath(new URL("../packs/", import.meta.url));

/** The companies that come with the emulator. */
export const bundledCompanies = (): string[] => readdirSync(BUNDLED).filter((name) => existsSync(join(BUNDLED, name, "pack.json"))).sort();

/** The form of a JSON file. A `?` marks an optional field, and `[x]` is a list of x. */
export type Shape = "text" | "number" | "boolean" | "any" | "texts by name" | [Shape] | { oneOf: string[] } | { fields: Record<string, Shape> };
export const fields = (f: Record<string, Shape>): Shape => ({ fields: f });

const SHAPES = {
  "pack.json": fields({ format: "number", name: "text", version: "text", "description?": "text", org: "text" }),
  "sources.json": fields({
    "cluster?": fields({ name: "text", "description?": "text", "appliance?": "text" }),
    sources: [
      fields({
        name: "text", "description?": "text", type: "text", connector: "text", connectionType: { oneOf: ["file", "direct"] }, owner: "text",
        accountSchema: fields({ identityAttribute: "text", displayAttribute: "text", attributes: ["text"] }),
        "entitlements?": fields({ attribute: "text", type: "text", values: [fields({ name: "text", value: "text", description: "text", "privileged?": "boolean" })] }),
        "accounts?": fields({ "where?": "texts by name", attributes: "texts by name" }),
        "uncorrelatedAccounts?": [fields({ attributes: "texts by name", "entitlements?": ["text"] })],
      }),
    ],
  }),
  "access.json": fields({
    "accessProfiles?": [fields({ name: "text", description: "text", owner: "text", source: "text", entitlements: ["text"], "requestable?": "boolean" })],
    "roles?": [
      fields({
        name: "text", description: "text", owner: "text", accessProfiles: ["text"], "requestable?": "boolean",
        "membership?": [fields({ attribute: "text", operation: { oneOf: ["EQUALS", "NOT_EQUALS", "CONTAINS", "STARTS_WITH", "ENDS_WITH"] }, value: "text" })],
      }),
    ],
    "grants?": [fields({ person: "text", "role?": "text", "accessProfile?": "text", "entitlement?": "text" })],
  }),
  "lifecycle.json": fields({
    "identityProfiles?": [fields({ name: "text", description: "text", owner: "text", source: "text", "priority?": "number", attributes: "any" })],
    states: [
      fields({
        name: "text", technicalName: "text", identityState: { oneOf: ["ACTIVE", "INACTIVE_SHORT_TERM", "INACTIVE_LONG_TERM"] }, accounts: { oneOf: ["ENABLE", "DISABLE"] }, "removeAllAccess?": "boolean",
      }),
    ],
  }),
} satisfies Record<string, Shape>;

export const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function check(value: Json, shape: Shape, at: string): void {
  const bad = (expected: string): never => {
    throw new PackError(`${at} must be ${expected}.`);
  };
  if (shape === "any") return;
  if (shape === "text") return typeof value === "string" && value.trim() ? undefined : bad("text");
  if (shape === "number" || shape === "boolean") return typeof value === shape ? undefined : bad(shape === "number" ? "a number" : "true or false");
  if (shape === "texts by name") {
    if (!isObject(value)) return bad("an object");
    // Empty text is fine here: an account attribute can be empty.
    for (const [key, v] of Object.entries(value)) if (typeof v !== "string") throw new PackError(`${at}.${key} must be text.`);
    return;
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) return bad("a list");
    return value.forEach((item, i) => check(item, shape[0], `${at}[${i}]`));
  }
  if ("oneOf" in shape) return shape.oneOf.includes(value) ? undefined : bad(`one of: ${shape.oneOf.join(", ")}`);
  if (!isObject(value)) return bad("an object");
  const known = new Map(Object.entries(shape.fields).map(([key, s]) => [key.replace("?", ""), { shape: s, optional: key.endsWith("?") }]));
  const dot = at.endsWith(":") ? " " : ".";
  for (const key of Object.keys(value)) if (!known.has(key)) throw new PackError(`${at}${dot}${key} is not a known field. Known: ${[...known.keys()].join(", ")}.`);
  for (const [key, field] of known) {
    if (value[key] !== undefined) check(value[key], field.shape, `${at}${dot}${key}`);
    else if (!field.optional) throw new PackError(`${at}${dot}${key} is missing.`);
  }
}

/** Finds a bundled company by name, or any folder by path. */
function folderOf(company: string): string {
  const isPath = /[/\\]/.test(company) || company === "." || company === "..";
  if (isPath) {
    if (!existsSync(company) || !statSync(company).isDirectory()) throw new PackError(`There is no folder ${resolve(company)}.`);
    return company;
  }
  if (!bundledCompanies().includes(company)) throw new PackError(`There is no company "${company}". Available: ${bundledCompanies().join(", ")}. For a folder of your own, give its path, such as ./${company}.`);
  return join(BUNDLED, company);
}

export function loadPack(company: string): Pack {
  const folder = folderOf(company);
  try {
    return read(folder);
  } catch (error) {
    if (error instanceof PackError) throw new PackError(`The company in ${resolve(folder)} cannot be used. ${error.message}`);
    throw error;
  }
}

function read(folder: string): Pack {
  const json = (file: string): Json => {
    try {
      return JSON.parse(readFileSync(join(folder, file), "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new PackError((error as NodeJS.ErrnoException).code === "ENOENT" ? `${file} is missing.` : `${file}: ${(error as Error).message}`);
    }
  };
  const checked = (file: keyof typeof SHAPES): Json => {
    const value = json(file);
    // Before the rest, because another format may have other fields.
    if (file === "pack.json" && isObject(value) && value.format !== FORMAT) throw new PackError(`pack.json: format must be ${FORMAT}, the only one that this version of the emulator reads.`);
    check(value, SHAPES[file], `${file}:`);
    return value;
  };
  const optional = (file: keyof typeof SHAPES): Json => (existsSync(join(folder, file)) ? checked(file) : {});

  const info = checked("pack.json");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(info.org)) throw new PackError("pack.json: org may only have lowercase letters, digits and dashes.");
  // A misspelled file name would otherwise go unnoticed.
  for (const file of readdirSync(folder)) {
    if (/\.(json|csv)$/i.test(file) && !(file in SHAPES) && file !== "people.csv") throw new PackError(`${file} is not a file that a company has. Known: people.csv, ${Object.keys(SHAPES).join(", ")}. Other API objects go in objects/.`);
  }

  const { cluster = {}, sources = [] } = optional("sources.json");
  const { accessProfiles = [], roles = [], grants = [] } = optional("access.json");
  const { identityProfiles = [], states = [{ name: "Active", technicalName: "active", identityState: "ACTIVE", accounts: "ENABLE" }] } = optional("lifecycle.json");
  const objects: Record<string, Obj[]> = {};
  for (const file of existsSync(join(folder, "objects")) ? readdirSync(join(folder, "objects")).sort() : []) {
    if (!file.endsWith(".json")) continue;
    const items = json(`objects/${file}`);
    if (!Array.isArray(items) || !items.every(isObject)) throw new PackError(`objects/${file} must be a list of objects.`);
    objects[file.slice(0, -".json".length)] = items;
  }
  return {
    name: info.name, version: info.version, org: info.org, ...readPeople(folder, states), sources, accessProfiles, roles, grants, identityProfiles, states, objects,
    cluster: { name: `${info.name} VA Cluster`, description: "", appliance: "va-01", ...cluster },
  };
}

/** Columns with a fixed meaning. The emulator fills in the attributes in `COMPUTED` itself. */
const FIXED = ["alias", "firstName", "lastName", "manager", "state", "employeeNumber"];
const COMPUTED = ["uid", "name", "firstname", "lastname", "displayName", "identificationNumber", "cloudLifecycleState"];

function readPeople(folder: string, states: StateSpec[]): Pick<Pack, "people" | "columns"> {
  const path = join(folder, "people.csv");
  if (!existsSync(path)) throw new PackError("people.csv is missing.");
  const rows = parseCsv(readFileSync(path, "utf8"));
  if (!rows.length) throw new PackError("people.csv has no people.");
  const columns = Object.keys(rows[0]!);
  for (const column of ["alias", "firstName", "lastName"]) if (!columns.includes(column)) throw new PackError(`people.csv has no column "${column}".`);
  for (const column of columns) {
    if (COMPUTED.includes(column) || !/^\w+$/.test(column)) throw new PackError(`people.csv: a column cannot be called "${column}".${COMPUTED.includes(column) ? " The emulator fills in that attribute." : ""}`);
  }

  const people = rows.map((row, i): Person => {
    const at = `people.csv, row ${i + 2}`;
    const { alias = "", firstName = "", lastName = "", manager = "", state = "", employeeNumber = "", ...rest } = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v.trim()]));
    if (!alias || !firstName || !lastName) throw new PackError(`${at}: alias, firstName and lastName are required.`);
    if (rest.startDate && !/^\d{4}-\d\d-\d\d$/.test(rest.startDate)) throw new PackError(`${at}: startDate "${rest.startDate}" must look like 2026-01-31.`);
    return { at, alias, firstName, lastName, manager, state: state || "active", employeeNumber: employeeNumber || String(1001 + i), attributes: Object.fromEntries(Object.entries(rest).filter(([, v]) => v)) };
  });

  const aliases = new Set(["slpt.admin"]);
  for (const { at, alias } of people) {
    if (aliases.has(alias)) throw new PackError(`${at}: alias "${alias}" is taken.`);
    aliases.add(alias);
  }
  for (const { at, manager, state } of people) {
    if (manager && !aliases.has(manager)) throw new PackError(`${at}: manager "${manager}" does not exist.`);
    if (!states.some((s) => s.technicalName === state)) throw new PackError(`${at}: state "${state}" is not in lifecycle.json. Known: ${states.map((s) => s.technicalName).join(", ")}.`);
  }
  return { people, columns: [...new Set([...FIXED, ...columns])] };
}
