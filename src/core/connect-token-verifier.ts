import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

/** A person who connected an AI app, such as ChatGPT or Claude, by signing in with WorkOS. */
export interface ConnectSignIn {
  /** The app they connected. An HTTPS URL for apps that identify themselves with one. */
  clientId: string;
  expiresAt: Date;
  issuedAt: Date;
  organizationId?: string;
  /** Identifies this connection, and stays the same when the app refreshes its token. */
  sessionId: string;
  subject: string;
}

export interface ConnectTokenVerifier {
  /** Returns null for a token that is not valid, and throws when that could not be checked. */
  verify(token: string): Promise<ConnectSignIn | null>;
}

const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "ERR_JOSE_GENERIC",
  "ERR_JWK_INVALID",
  "ERR_JWKS_INVALID",
  "ERR_JWKS_TIMEOUT"
]);

/** API keys never contain dots, so the shape alone tells the two credentials apart. */
export function looksLikeSignInToken(token: string): boolean {
  return /^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token);
}

/** Reads an AuthKit hostname such as `example.authkit.app`. Empty turns AI app sign-in off. */
export function parseAuthkitDomain(value: string | undefined): string | undefined {
  const domain = value?.trim().toLowerCase();
  if (!domain) return undefined;
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(domain)) {
    throw new Error("The AuthKit domain must be a hostname without https:// or a path");
  }
  return domain;
}

export function createConnectTokenVerifier(options: {
  authkitDomain: string;
  keys?: JWTVerifyGetKey;
  /** The MCP server's address, which WorkOS puts in the token's `aud` claim. */
  resource: string;
}): ConnectTokenVerifier {
  const issuer = `https://${options.authkitDomain}`;
  const keys = options.keys ?? createRemoteJWKSet(new URL(`${issuer}/oauth2/jwks`));
  return Object.freeze({
    async verify(token: string): Promise<ConnectSignIn | null> {
      let claims: JWTPayload;
      try {
        ({ payload: claims } = await jwtVerify(token, keys, {
          algorithms: ["RS256"],
          audience: options.resource,
          issuer,
          requiredClaims: ["exp", "iat", "sub"]
        }));
      } catch (error) {
        if (error instanceof errors.JOSEError && !UNAVAILABLE_CODES.has(error.code)) return null;
        throw error;
      }
      const { client_id: clientId, exp, iat, org_id: organizationId, sid, sub } = claims;
      // The same issuer signs tokens for autonomous agents, which have no person behind them.
      if (claims.sub_profile === "ai_agent") return null;
      if (!sub || exp === undefined || iat === undefined || typeof sid !== "string" || !sid) {
        return null;
      }
      return Object.freeze({
        clientId: typeof clientId === "string" ? clientId : "",
        expiresAt: new Date(exp * 1_000),
        issuedAt: new Date(iat * 1_000),
        ...(typeof organizationId === "string" && organizationId ? { organizationId } : {}),
        sessionId: sid,
        subject: sub
      });
    }
  });
}
