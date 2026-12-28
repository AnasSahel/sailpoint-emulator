import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Clock } from "./clock.ts";
import type { Json } from "./schema.ts";

export type Obj = Record<string, Json>;

export const hexId = () => randomBytes(16).toString("hex");
export const uuid = () => randomUUID();
/** A stable ID, so the seed data has the same IDs on every start and tests can hard-code them. */
export const stableId = (key: string) => createHash("md5").update(key).digest("hex");
export const stableUuid = (key: string) => stableId(key).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, "$1-$2-4$3-8$4-$5");

/** One REST collection, such as `/roles` or `/sources/<id>/schemas`. */
export class Collection {
  readonly path: string;
  readonly #items: Map<string, Obj>;
  readonly #touch: () => void;
  readonly #now: () => string;

  constructor(path: string, items: Map<string, Obj>, touch: () => void, now: () => string) {
    this.path = path;
    this.#items = items;
    this.#touch = touch;
    this.#now = now;
  }

  all(): Obj[] {
    return [...this.#items.values()];
  }

  /** Looks up by ID, then by the other keys that SailPoint paths use (`key`, `name`, ...). */
  get(id: string): Obj | undefined {
    const direct = this.#items.get(id);
    if (direct) return direct;
    for (const field of ["key", "name", "technicalName", "scriptName", "usageType", "type", "alias"]) {
      for (const item of this.#items.values()) if (item[field] === id) return item;
    }
    return undefined;
  }

  find(predicate: (item: Obj) => boolean): Obj | undefined {
    for (const item of this.#items.values()) if (predicate(item)) return item;
    return undefined;
  }

  put(item: Obj): Obj {
    this.#items.set(keyOf(item), item);
    this.#touch();
    return item;
  }

  /** Changes an item in place and stamps `modified`. */
  update(item: Obj, changes: Obj = {}): Obj {
    Object.assign(item, changes);
    if ("modified" in item || "created" in item) item.modified = this.#now();
    this.#touch();
    return item;
  }

  delete(item: Obj): void {
    this.#items.delete(keyOf(item));
    this.#touch();
  }

  get size(): number {
    return this.#items.size;
  }
}

const keyOf = (item: Obj): string => String(item.id ?? item.key ?? item.name ?? item.scriptName ?? item.usageType ?? item.type);

/** All emulator state. Plain JSON in memory, optionally mirrored to a file. */
export class Store {
  readonly clock = new Clock(this);
  #collections = new Map<string, Map<string, Obj>>();
  #values = new Map<string, Json>();
  readonly #file: string | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(file?: string) {
    this.#file = file;
  }

  /** Loads the data file. Returns false when there is nothing to load. */
  load(): boolean {
    if (!this.#file || !existsSync(this.#file)) return false;
    this.restore(JSON.parse(readFileSync(this.#file, "utf8")));
    return true;
  }

  collection(path: string): Collection {
    let items = this.#collections.get(path);
    if (!items) this.#collections.set(path, (items = new Map()));
    return new Collection(path, items, () => this.#changed(), () => this.now());
  }

  /** The tenant's time, as the API writes it. */
  now(): string {
    return new Date(this.clock.time).toISOString();
  }

  has(path: string): boolean {
    return (this.#collections.get(path)?.size ?? 0) > 0;
  }

  /** Drops a collection and everything nested under an item, for example a source's schemas. */
  dropUnder(prefix: string): void {
    for (const path of this.#collections.keys()) if (path.startsWith(prefix)) this.#collections.delete(path);
    for (const path of this.#values.keys()) if (path.startsWith(prefix)) this.#values.delete(path);
    this.#changed();
  }

  value(path: string): Json {
    return this.#values.get(path);
  }

  setValue(path: string, value: Json): Json {
    if (value === undefined) this.#values.delete(path);
    else this.#values.set(path, value);
    this.#changed();
    return value;
  }

  snapshot(): Json {
    return {
      collections: Object.fromEntries([...this.#collections].map(([path, items]) => [path, [...items.values()]])),
      values: Object.fromEntries(this.#values),
    };
  }

  restore(snapshot: Json): void {
    const copy = structuredClone(snapshot);
    this.#collections = new Map(
      Object.entries<Obj[]>(copy.collections ?? {}).map(([path, items]) => [path, new Map(items.map((item) => [keyOf(item), item]))]),
    );
    this.#values = new Map(Object.entries(copy.values ?? {}));
    this.#changed();
  }

  clear(): void {
    this.restore({});
  }

  flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#file) return;
    writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.snapshot()));
    renameSync(`${this.#file}.tmp`, this.#file);
  }

  #changed(): void {
    if (!this.#file || this.#timer) return;
    this.#timer = setTimeout(() => this.flush(), 200);
    this.#timer.unref();
  }
}
