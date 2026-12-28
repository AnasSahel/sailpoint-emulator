import type { Emulator } from "./emulator.ts";
import type { Obj } from "./store.ts";

/** Work that is due at a time. It is plain data, so that it survives a restart. */
export interface Job {
  kind: string;
  /** Milliseconds on the tenant's clock. */
  due: number;
  data: Obj;
}

/** What a kind of job does. Handlers define these, next to the operation that starts the job. */
export interface JobKind {
  run(emulator: Emulator, data: Obj): void;
  /** Called while the job is not due yet, to show how far it is. */
  progress?(emulator: Emulator, job: Job): void;
}

const KEY = "/_jobs";

/**
 * The background jobs of the tenant. Nothing runs in the background: `settle` catches up before each
 * request, so the same calls give the same result on every run.
 */
export class Jobs {
  readonly #emulator: Emulator;
  readonly #kinds: Record<string, JobKind>;
  #settling = false;

  constructor(emulator: Emulator, kinds: Record<string, JobKind>) {
    this.#emulator = emulator;
    this.#kinds = kinds;
  }

  get #list(): Job[] {
    return this.#emulator.store.value(KEY) ?? [];
  }

  #save(jobs: Job[]): void {
    this.#emulator.store.setValue(KEY, jobs.length ? jobs : undefined);
  }

  /** Without a delay, the job is done when this returns. */
  start(kind: string, data: Obj, delayMs = 0): void {
    this.#save([...this.#list, { kind, due: this.#emulator.store.clock.time + delayMs, data }]);
    this.settle();
  }

  /** Does everything that is due, the earliest first, each at the time when it was due. */
  settle(): void {
    // A job can start another one. The loop below gets to it.
    if (this.#settling) return;
    this.#settling = true;
    const { clock } = this.#emulator.store;
    try {
      const time = clock.time;
      for (;;) {
        const jobs = this.#list;
        const due = jobs.filter((job) => job.due <= time);
        if (!due.length) break;
        const next = due.reduce((a, b) => (b.due < a.due ? b : a));
        // Removed first, so that a job that fails does not come back on every request.
        this.#save(jobs.filter((job) => job !== next));
        clock.at(next.due, () => this.#kinds[next.kind]!.run(this.#emulator, next.data));
      }
      for (const job of this.#list) this.#kinds[job.kind]!.progress?.(this.#emulator, job);
    } finally {
      this.#settling = false;
    }
  }
}
