import type { Json } from "./schema.ts";

/** Where the clock keeps its setting, so that it is saved, restored and reset with the rest of the tenant. */
interface Values {
  value(path: string): Json;
  setValue(path: string, value: Json): Json;
}

/** `offset` milliseconds from real time, or stopped at `frozen`. */
type Setting = { offset: number } | { frozen: number };

const KEY = "/_clock";
/** Later dates no longer have the four-digit year that the API's dates have. */
const END = Date.UTC(9999, 0);

/** The tenant's time. It is real time until someone moves or freezes it. */
export class Clock {
  readonly #values: Values;
  #pinned: number | undefined;

  constructor(values: Values) {
    this.#values = values;
  }

  get #setting(): Setting {
    return this.#values.value(KEY) ?? { offset: 0 };
  }

  /** In milliseconds, like `Date.now()`. */
  get time(): number {
    if (this.#pinned !== undefined) return this.#pinned;
    const setting = this.#setting;
    return "frozen" in setting ? setting.frozen : Date.now() + setting.offset;
  }

  get frozen(): boolean {
    return "frozen" in this.#setting;
  }

  /** Returns false when that is further than dates go. */
  advance(ms: number): boolean {
    if (this.time + ms >= END) return false;
    const setting = this.#setting;
    this.#values.setValue(KEY, "frozen" in setting ? { frozen: setting.frozen + ms } : { offset: setting.offset + ms });
    return true;
  }

  /** Time goes on from where it stopped. */
  freeze(frozen: boolean): void {
    if (frozen === this.frozen) return;
    this.#values.setValue(KEY, frozen ? { frozen: this.time } : { offset: this.time - Date.now() });
  }

  /** Runs something as if it were that time, for work that was due earlier. */
  at(time: number, work: () => void): void {
    const before = this.#pinned;
    this.#pinned = time;
    try {
      work();
    } finally {
      this.#pinned = before;
    }
  }
}
