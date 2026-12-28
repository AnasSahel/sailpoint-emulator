import { randomUUID } from "node:crypto";

/** An error in the format of the SailPoint API: `{ detailCode, trackingId, messages, causes }`. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, detailCode: string, text: string, body?: unknown) {
    super(text);
    this.status = status;
    this.body = body ?? {
      detailCode,
      trackingId: randomUUID().replaceAll("-", ""),
      messages: [{ locale: "en-US", localeOrigin: "DEFAULT", text }],
      causes: [],
    };
  }
}

export const badRequest = (text: string) => new ApiError(400, "400.1 Bad request content", text);
export const notFound = (what: string, id?: string) =>
  new ApiError(404, "404 Not found", id === undefined ? what : `The server did not find a current representation for the target resource: ${what} "${id}".`);
export const conflict = (text: string) => new ApiError(400, "400.1.409 Reference conflict", text);
export const unauthorized = (text: string) => new ApiError(401, "", text, { error: text });
/** For calls that the emulator could only pretend to carry out. See docs/decisions/0001-unsupported-writes-fail.md. */
export const unsupported = (operation: string) =>
  new ApiError(501, "501 Not implemented", `Not supported by the emulator: ${operation}. Nothing was changed. A real tenant does support this operation.`);
export const forbidden = (text: string) => new ApiError(403, "403 Forbidden", text);
