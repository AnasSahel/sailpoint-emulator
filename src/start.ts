import type { AddressInfo } from "node:net";
import { DEFAULT_CLIENT_ID, DEFAULT_CLIENT_SECRET } from "./auth.ts";
import { type Config, Emulator } from "./emulator.ts";
import type { Incidents } from "./incidents.ts";
import { type ServerOptions, createServer } from "./server.ts";

export interface StartOptions extends Partial<Config>, ServerOptions {
  /** 0, the default, picks a free one. */
  port?: number;
  /** Address to listen on. The credentials are public, so keep the default, 127.0.0.1, on a shared network. */
  host?: string;
}

/** A tenant that is running. Several can run at the same time. */
export interface RunningEmulator {
  /** The base URL for an SDK. The token URL is this with `/oauth/token` behind it. */
  readonly url: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** The tenant itself: its `store`, its `config`, and `handle` to call it without HTTP. */
  readonly emulator: Emulator;
  readonly incidents: Incidents;
  /** Moves the tenant's time forward, and does what became due. */
  advance(seconds: number): void;
  /** Back to the company and the incidents chosen at start, and to real time. */
  reset(): void;
  /** Stops the server, cuts open connections, and writes the data file if there is one. */
  close(): Promise<void>;
}

/** Starts a tenant on this machine. Rejects when an option is wrong or the port is taken. */
export async function startEmulator({ port = 0, host = "127.0.0.1", tls, log, ...config }: StartOptions = {}): Promise<RunningEmulator> {
  const emulator = new Emulator(config);
  const server = createServer(emulator, { tls, log });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const name = ["127.0.0.1", "0.0.0.0", "::"].includes(host) ? "localhost" : host.includes(":") ? `[${host}]` : host;
  return {
    url: `${tls ? "https" : "http"}://${name}:${(server.address() as AddressInfo).port}`,
    clientId: DEFAULT_CLIENT_ID,
    clientSecret: DEFAULT_CLIENT_SECRET,
    emulator,
    incidents: emulator.incidents,
    advance: (seconds) => emulator.advance(seconds),
    reset: () => emulator.reset(),
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      emulator.store.flush();
    },
  };
}
