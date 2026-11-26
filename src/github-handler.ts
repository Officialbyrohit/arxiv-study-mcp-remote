import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import {
  buildApprovedClientCookie,
  buildCookieHeader,
  createSignedOAuthState,
  isClientApproved,
  isHttpsRequest,
  isSameOriginSubmission,
  parseCookies,
  renderApprovalDialog,
  signToken,
  verifySignedOAuthState,
  verifyToken,
} from "./oauth-utils";
import type { AuthProps, Env } from "./types";

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
const GITHUB_USER_AGENT = "arxiv-study-mcp-remote/0.1.0 (cloudflare-worker)";

const CSRF_STATE_COOKIE = "mcp_oauth_csrf";
const OAUTH_NONCE_COOKIE = "mcp_oauth_nonce";

interface CsrfPayload {
  csrf: string;
  exp: number;
}

interface ConsentKvRecord {
  clientId: string;
}

interface OAuthTxKvRecord {
  oauthReqInfo: AuthRequest;
  nonce: string;
}

interface GitHubUser {
  id: number;
  login: string;
  name?: string | null;
}

function redirectToGitHubUrl(
  env: Env,
  requestUrl: URL,
  stateToken: string
): string {
  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  url.searchParams.set("redirect_uri", new URL("/callback", requestUrl.origin).toString());
  url.searchParams.set("scope", "read:user");
  url.searchParams.set("state", stateToken);
  return url.toString();
}

function isLoginAllowed(login: string, allowedListRaw?: string): boolean {
  const entries = (allowedListRaw ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (entries.length === 0) {
    return true;
  }
  return entries.includes(login.toLowerCase());
}

async function exchangeGitHubCode(
  env: Env,
  code: string,
  redirectUri: string
): Promise<string> {
  const response = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": GITHUB_USER_AGENT,
    },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`GitHub token exchange failed with status ${response.status}.`);
  }

  const data = (await response.json()) as { access_token?: string; error?: string };
  if (!data.access_token) {
    throw new Error(data.error ? `GitHub OAuth error: ${data.error}` : "GitHub did not return an access token.");
  }
  return data.access_token;
}

async function fetchGitHubUser(accessToken: string): Promise<GitHubUser> {
  const response = await fetch(GITHUB_USER_URL, {
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": GITHUB_USER_AGENT,
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`GitHub user lookup failed with status ${response.status}.`);
  }

  const user = (await response.json()) as Partial<GitHubUser>;
  if (typeof user.id !== "number" || typeof user.login !== "string" || !user.login) {
    throw new Error("GitHub user response was missing required fields.");
  }
  return {
    id: user.id,
    login: user.login,
    name: user.name ?? null,
  };
}

export const githubHandler = new Hono<{ Bindings: Env }>();

githubHandler.get("/", (c) => {
  return c.json({
    name: "arxiv-study-mcp-remote",
    status: "ok",
    mcpEndpoint: "/mcp",
    auth: "GitHub OAuth 2.1",
  });
});

githubHandler.get("/health", (c) => {
  return c.json({ ok: true, service: "arxiv-study-mcp-remote" });
});

githubHandler.get("/authorize", async (c) => {
  try {
    const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
    if (!oauthReqInfo.clientId) {
      return c.text("Invalid OAuth request: missing client_id.", 400);
    }

    const secure = isHttpsRequest(c.req.raw);
    const requestUrl = new URL(c.req.url);

    if (await isClientApproved(c.req.raw, c.env.COOKIE_ENCRYPTION_KEY, oauthReqInfo.clientId)) {
      const { stateToken, nonce, txId } = await createSignedOAuthState(
        c.env.COOKIE_ENCRYPTION_KEY
      );
      await c.env.OAUTH_KV.put(
        `oauth_tx:${txId}`,
        JSON.stringify({ oauthReqInfo, nonce } satisfies OAuthTxKvRecord),
        { expirationTtl: 600 }
      );
      const nonceCookie = buildCookieHeader(OAUTH_NONCE_COOKIE, nonce, {
        maxAgeSeconds: 600,
        secure,
      });
      return new Response(null, {
        status: 302,
        headers: {
          Location: redirectToGitHubUrl(c.env, requestUrl, stateToken),
          "Set-Cookie": nonceCookie,
        },
      });
    }

    const clientInfo = await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId);
    const clientName = clientInfo?.clientName || oauthReqInfo.clientId;
    const redirectOrigin = new URL(oauthReqInfo.redirectUri).origin;

    const csrfToken = crypto.randomUUID();
    await c.env.OAUTH_KV.put(
      `consent_csrf:${csrfToken}`,
      JSON.stringify({ clientId: oauthReqInfo.clientId } satisfies ConsentKvRecord),
      { expirationTtl: 600 }
    );
    const signedCsrf = await signToken(c.env.COOKIE_ENCRYPTION_KEY, {
      csrf: csrfToken,
      exp: Date.now() + 10 * 60 * 1000,
    } satisfies CsrfPayload);
    const encodedOAuthState = await signToken(c.env.COOKIE_ENCRYPTION_KEY, {
      oauthReqInfo,
      exp: Date.now() + 10 * 60 * 1000,
    });

    const html = renderApprovalDialog({
      clientName,
      clientId: oauthReqInfo.clientId,
      redirectOrigin,
      scopes: oauthReqInfo.scope,
      csrfToken,
      encodedOAuthState,
    });

    return new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Set-Cookie": buildCookieHeader(CSRF_STATE_COOKIE, signedCsrf, {
          maxAgeSeconds: 600,
          secure,
        }),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid authorization request.";
    return c.text(`Authorization error: ${message}`, 400);
  }
});

githubHandler.post("/authorize", async (c) => {
  try {
    const originHeader = c.req.raw.headers.get("Origin");
    const expectedOrigin = new URL(c.req.url).origin;
    if (originHeader && originHeader !== expectedOrigin) {
      return c.text("Cross-origin authorization request rejected.", 403);
    }

    const form = await c.req.formData();
    const submittedCsrf = String(form.get("csrf_token") ?? "");
    const encodedOAuthState = String(form.get("oauth_state") ?? "");
    if (!submittedCsrf || !encodedOAuthState) {
      return c.text("Missing CSRF token.", 403);
    }

    const cookies = parseCookies(c.req.raw.headers.get("Cookie"));
    const signedCsrfCookie = cookies[CSRF_STATE_COOKIE];
    let cookieMatches = false;
    if (signedCsrfCookie) {
      const csrfPayload = await verifyToken<CsrfPayload>(
        c.env.COOKIE_ENCRYPTION_KEY,
        signedCsrfCookie
      );
      if (!csrfPayload || Date.now() > csrfPayload.exp || csrfPayload.csrf !== submittedCsrf) {
        return c.text("Invalid or expired CSRF cookie.", 403);
      }
      cookieMatches = true;
    }

    if (!cookieMatches && !isSameOriginSubmission(c.req.raw)) {
      return c.text("Missing CSRF origin or cookie verification.", 403);
    }

    const kvKey = `consent_csrf:${submittedCsrf}`;
    const consentRecord = await c.env.OAUTH_KV.get<ConsentKvRecord>(kvKey, "json");
    await c.env.OAUTH_KV.delete(kvKey);
    if (!consentRecord) {
      return c.text("Invalid or expired CSRF token.", 403);
    }

    const stateEnvelope = await verifyToken<{ oauthReqInfo: AuthRequest; exp: number }>(
      c.env.COOKIE_ENCRYPTION_KEY,
      encodedOAuthState
    );
    if (
      !stateEnvelope ||
      Date.now() > stateEnvelope.exp ||
      !stateEnvelope.oauthReqInfo?.clientId ||
      stateEnvelope.oauthReqInfo.clientId !== consentRecord.clientId
    ) {
      return c.text("Invalid or expired authorization session.", 400);
    }

    const secure = isHttpsRequest(c.req.raw);
    const { stateToken, nonce, txId } = await createSignedOAuthState(
      c.env.COOKIE_ENCRYPTION_KEY
    );
    await c.env.OAUTH_KV.put(
      `oauth_tx:${txId}`,
      JSON.stringify({ oauthReqInfo: stateEnvelope.oauthReqInfo, nonce } satisfies OAuthTxKvRecord),
      { expirationTtl: 600 }
    );

    const approvalCookie = await buildApprovedClientCookie(
      c.req.raw,
      c.env.COOKIE_ENCRYPTION_KEY,
      stateEnvelope.oauthReqInfo.clientId
    );
    const nonceCookie = buildCookieHeader(OAUTH_NONCE_COOKIE, nonce, {
      maxAgeSeconds: 600,
      secure,
    });
    const clearCsrfCookie = buildCookieHeader(CSRF_STATE_COOKIE, "", {
      maxAgeSeconds: 0,
      secure,
    });

    const headers = new Headers({
      Location: redirectToGitHubUrl(c.env, new URL(c.req.url), stateToken),
    });
    headers.append("Set-Cookie", approvalCookie);
    headers.append("Set-Cookie", nonceCookie);
    headers.append("Set-Cookie", clearCsrfCookie);

    return new Response(null, { status: 302, headers });
  } catch {
    return c.text("Could not process authorization form.", 400);
  }
});

githubHandler.get("/callback", async (c) => {
  try {
    const url = new URL(c.req.url);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) {
      return c.text("Missing OAuth code or state parameter.", 400);
    }

    const cookies = parseCookies(c.req.raw.headers.get("Cookie"));
    const cookieNonce = cookies[OAUTH_NONCE_COOKIE];
    const verifiedState = await verifySignedOAuthState(
      c.env.COOKIE_ENCRYPTION_KEY,
      state,
      cookieNonce
    );
    if (!verifiedState) {
      return c.text("Invalid or expired OAuth state.", 400);
    }

    const txKey = `oauth_tx:${verifiedState.txId}`;
    const txRecord = await c.env.OAUTH_KV.get<OAuthTxKvRecord>(txKey, "json");
    await c.env.OAUTH_KV.delete(txKey);
    if (!txRecord || txRecord.nonce !== verifiedState.nonce || !txRecord.oauthReqInfo?.clientId) {
      return c.text("Invalid or expired OAuth state.", 400);
    }
    const oauthReqInfo = txRecord.oauthReqInfo;

    const callbackUrl = new URL("/callback", url.origin).toString();
    const githubAccessToken = await exchangeGitHubCode(c.env, code, callbackUrl);
    const ghUser = await fetchGitHubUser(githubAccessToken);

    if (!isLoginAllowed(ghUser.login, c.env.ALLOWED_GITHUB_LOGINS)) {
      return c.text("Access denied: your GitHub account is not on the allowlist.", 403);
    }

    const props: AuthProps = {
      userId: String(ghUser.id),
      login: ghUser.login,
      name: ghUser.name ?? ghUser.login,
    };

    const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
      request: oauthReqInfo,
      userId: props.userId,
      metadata: {
        label: ghUser.login,
      },
      scope: oauthReqInfo.scope,
      props,
    });

    const secure = isHttpsRequest(c.req.raw);
    return new Response(null, {
      status: 302,
      headers: {
        Location: redirectTo,
        "Set-Cookie": buildCookieHeader(OAUTH_NONCE_COOKIE, "", {
          maxAgeSeconds: 0,
          secure,
        }),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "OAuth callback failed.";
    return c.text(`Authentication error: ${message}`, 500);
  }
});
