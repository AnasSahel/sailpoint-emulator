import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Caller } from "./context.ts";
import type { Emulator } from "./emulator.ts";
import { ApiError, unauthorized } from "./errors.ts";
import { type Obj, uuid } from "./store.ts";

/** Fixed credentials. The CLI wants a 32-character ID and a 64-character secret. */
export const DEFAULT_CLIENT_ID = "sailpoint-emulator-client-000001";
export const DEFAULT_CLIENT_SECRET = "sailpoint-emulator-secret-".padEnd(64, "0");

const TOKEN_SECONDS = 43_199;
const REFRESH_SECONDS = 86_400;
const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");
const oauthError = (status: number, error: string, description: string) =>
  new ApiError(status, "", description, { error, error_description: description });

/** OAuth 2.0 as the tenant does it: client credentials, authorization code with PKCE, and refresh. */
export class Auth {
  readonly #emulator: Emulator;
  readonly #codes = new Map<string, { clientId: string; redirectUri: string; challenge: string | null; identityId: string; expires: number }>();

  constructor(emulator: Emulator) {
    this.#emulator = emulator;
  }

  /** The tenant name keys the signature, so tokens that a client cached survive an emulator restart. */
  #sign(input: string): string {
    return createHmac("sha256", `sailpoint-emulator:${this.#emulator.config.org}`).update(input).digest("base64url");
  }

  #jwt(claims: Obj): string {
    const input = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
    return `${input}.${this.#sign(input)}`;
  }

  #verify(token: string): Obj {
    const [header, payload, signature] = token.split(".");
    if (!header || !payload || !signature) throw unauthorized("JWT validation failed: JWT is malformed");
    const expected = Buffer.from(this.#sign(`${header}.${payload}`));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw unauthorized("JWT validation failed: JWT signature is invalid");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (claims.exp * 1000 < Date.now()) throw unauthorized("JWT validation failed: JWT is expired");
    return claims;
  }

  authenticate(header: string | undefined): Caller {
    if (!header) throw unauthorized("JWT validation failed: JWT is required");
    const claims = this.#verify(header.replace(/^Bearer\s+/i, ""));
    if (claims.token_use === "refresh") throw unauthorized("JWT validation failed: this is a refresh token");
    return { identityId: claims.identity_id, clientId: claims.client_id, scopes: claims.scope };
  }

  /** Finds a client among the default credentials, personal access tokens and OAuth clients. */
  #client(id: string): { secret?: string; identityId?: string; scopes: string[]; redirectUris?: string[]; seconds?: number } | undefined {
    const { store, adminId } = this.#emulator;
    const all = ["sp:scopes:all"];
    if (id === "sailapps") return { scopes: all, redirectUris: ["https://developer.sailpoint.com/sailapps"] };
    const pat = store.collection("/personal-access-tokens").get(id);
    if (pat && pat.id === id) {
      if (pat.expirationDate && Date.parse(pat.expirationDate) < this.#emulator.store.clock.time) throw oauthError(401, "invalid_client", "Personal access token has expired");
      pat.lastUsed = this.#emulator.store.now();
      return { secret: pat._secret, identityId: pat.owner?.id ?? adminId, scopes: pat.scope ?? all, seconds: pat.accessTokenValiditySeconds };
    }
    const client = store.collection("/oauth-clients").get(id);
    if (!client || client.id !== id || client.enabled === false) return undefined;
    client.lastUsed = this.#emulator.store.now();
    return { secret: client._secret, scopes: client.scope ?? all, redirectUris: client.redirectUris ?? [], seconds: client.accessTokenValiditySeconds };
  }

  #tokens(clientId: string, identityId: string | undefined, scopes: string[], seconds = TOKEN_SECONDS, refreshable = false): Obj {
    const { config, store } = this.#emulator;
    const identity = identityId ? store.collection("/identities").get(identityId) : undefined;
    const issued = Math.floor(Date.now() / 1000);
    const jti = uuid();
    const shared = {
      tenant_id: this.#emulator.tenantId,
      pod: config.pod,
      org: config.org,
      identity_id: identity?.id,
      user_name: identity?.alias,
      strong_auth: true,
      client_id: clientId,
      scope: scopes,
      iat: issued,
    };
    return {
      access_token: this.#jwt({ ...shared, internal: false, authorities: identity ? ["ORG_ADMIN"] : [], strong_auth_supported: true, exp: issued + seconds, jti }),
      token_type: "bearer",
      ...(refreshable && { refresh_token: this.#jwt({ ...shared, token_use: "refresh", exp: issued + REFRESH_SECONDS, jti: uuid() }) }),
      expires_in: seconds,
      scope: scopes.join(" "),
      tenant_id: this.#emulator.tenantId,
      internal: false,
      pod: config.pod,
      strong_auth_supported: true,
      org: config.org,
      claims_supported: false,
      identity_id: identity?.id,
      strong_auth: true,
      jti,
    };
  }

  /** `POST /oauth/token`. Parameters may come from the query string, a form or a multipart body. */
  token(input: Record<string, string>): Obj {
    const id = input.client_id ?? "";
    const client = this.#client(id);
    const fail = () => oauthError(401, "invalid_client", "Client authentication failed");
    if (!client) throw fail();
    const secretOk = client.secret === undefined || client.secret === input.client_secret;

    switch (input.grant_type) {
      case "client_credentials":
        if (client.secret === undefined || !secretOk) throw fail();
        return this.#tokens(id, client.identityId, client.scopes, client.seconds);
      case "authorization_code": {
        const code = this.#codes.get(input.code ?? "");
        this.#codes.delete(input.code ?? "");
        if (!code || code.expires < Date.now() || code.clientId !== id || code.redirectUri !== input.redirect_uri) {
          throw oauthError(400, "invalid_grant", "Invalid authorization code");
        }
        if (code.challenge) {
          const actual = createHash("sha256").update(input.code_verifier ?? "").digest("base64url");
          if (actual !== code.challenge) throw oauthError(400, "invalid_grant", "PKCE verification failed");
        } else if (!secretOk || client.secret === undefined) throw fail();
        return this.#tokens(id, code.identityId, client.scopes, client.seconds, true);
      }
      case "refresh_token": {
        const claims = this.#verify(input.refresh_token ?? "");
        if (claims.token_use !== "refresh" || claims.client_id !== id) throw oauthError(400, "invalid_grant", "Invalid refresh token");
        return this.#tokens(id, claims.identity_id, claims.scope, client.seconds, true);
      }
      default:
        throw oauthError(400, "unsupported_grant_type", `Unsupported grant type: ${input.grant_type ?? "(none)"}`);
    }
  }

  /** `GET /oauth/authorize`. There is no login page: it signs in as the admin, or as `login_hint` (an alias). */
  authorize(query: URLSearchParams): string {
    const id = query.get("client_id") ?? "";
    const redirectUri = query.get("redirect_uri") ?? "";
    const client = this.#client(id);
    if (!client?.redirectUris) throw oauthError(400, "invalid_request", "Unknown client_id");
    const loopback = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(redirectUri);
    if (!client.redirectUris.includes(redirectUri) && !(id === "sailapps" && loopback)) {
      throw oauthError(400, "invalid_request", "redirect_uri is not registered for this client");
    }
    if (query.get("response_type") !== "code") throw oauthError(400, "unsupported_response_type", "Only response_type=code is supported");
    const challenge = query.get("code_challenge");
    if (challenge && query.get("code_challenge_method") !== "S256") throw oauthError(400, "invalid_request", "Only S256 PKCE is supported");
    const hint = query.get("login_hint");
    const identity = hint ? this.#emulator.store.collection("/identities").get(hint) : undefined;
    if (hint && !identity) throw oauthError(400, "invalid_request", `No identity with the alias "${hint}"`);
    const code = randomBytes(16).toString("base64url");
    this.#codes.set(code, { clientId: id, redirectUri, challenge, identityId: identity?.id ?? this.#emulator.adminId, expires: Date.now() + 300_000 });
    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    const state = query.get("state");
    if (state) target.searchParams.set("state", state);
    return target.href;
  }

  info(baseUrl: string): Obj {
    return {
      authorizeEndpoint: `${baseUrl}/oauth/authorize`,
      tokenEndpoint: `${baseUrl}/oauth/token`,
      tenantId: this.#emulator.tenantId,
      pod: this.#emulator.config.pod,
      org: this.#emulator.config.org,
    };
  }
}

/** `idn:role:manage` covers `idn:role:read`, and `sp:scopes:all` covers everything. */
export function scopeAllows(granted: string[], needed: string[] | undefined): boolean {
  if (!needed?.length || granted.some((s) => s === "sp:scopes:all" || s === "sp:scopes:default")) return true;
  return needed.some((n) => granted.includes(n) || (n.endsWith(":read") && granted.includes(n.replace(/:read$/, ":manage"))));
}
