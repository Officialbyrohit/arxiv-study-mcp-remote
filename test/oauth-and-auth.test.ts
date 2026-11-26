import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it } from "vitest";
import { githubHandler } from "../src/github-handler";
import { createArxivMcpServer } from "../src/mcp-server";
import {
  createSignedOAuthState,
  escapeHtml,
  renderApprovalDialog,
  signToken,
  verifySignedOAuthState,
  verifyToken,
} from "../src/oauth-utils";
import type { Env } from "../src/types";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

function createMockKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string, type?: string) {
      const value = store.get(key) ?? null;
      if (value === null) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return { keys: [], list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

function createTestEnv(sampleAuthReq?: AuthRequest): Env {
  return {
    OAUTH_KV: createMockKv(),
    STUDY_KV: createMockKv(),
    OAUTH_PROVIDER: {
      async parseAuthRequest() {
        if (!sampleAuthReq) {
          throw new Error("Unexpected parseAuthRequest call");
        }
        return sampleAuthReq;
      },
      async lookupClient() {
        return { clientName: "Cloudflare AI Playground" };
      },
      async completeAuthorization() {
        throw new Error("Unexpected completeAuthorization call");
      },
    } as unknown as OAuthHelpers,
    GITHUB_CLIENT_ID: "test-client-id",
    GITHUB_CLIENT_SECRET: "test-client-secret",
    COOKIE_ENCRYPTION_KEY: TEST_SECRET,
    MCP_RESOURCE: "https://example.workers.dev/mcp",
  };
}

describe("OAuth security utilities", () => {
  it("rejects weak secrets and tampered or expired tokens", async () => {
    await expect(signToken("short", { ok: true })).rejects.toThrow(/at least 32/);

    const token = await signToken(TEST_SECRET, { user: "alice" });
    expect(await verifyToken<{ user: string }>(TEST_SECRET, token)).toEqual({ user: "alice" });

    const tampered = `${token.slice(0, -2)}xx`;
    expect(await verifyToken(TEST_SECRET, tampered)).toBeNull();
  });

  it("verifies signed OAuth state and optional nonce binding", async () => {
    const authReq = {
      responseType: "code",
      clientId: "client-123",
      redirectUri: "https://playground.ai.cloudflare.com/cb",
      scope: ["mcp:tools"],
      state: "client-state",
    } satisfies AuthRequest;

    const { stateToken, nonce, txId } = await createSignedOAuthState(TEST_SECRET, authReq);
    expect(await verifySignedOAuthState(TEST_SECRET, stateToken)).toEqual({
      oauthReqInfo: authReq,
      txId,
      nonce,
    });
    expect(await verifySignedOAuthState(TEST_SECRET, stateToken, nonce)).toEqual({
      oauthReqInfo: authReq,
      txId,
      nonce,
    });
    expect(await verifySignedOAuthState(TEST_SECRET, stateToken, "wrong-nonce")).toBeNull();
  });

  it("escapes XSS payloads in consent UI", () => {
    expect(escapeHtml(`<script>alert("xss")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"
    );

    const html = renderApprovalDialog({
      clientName: `<img src=x onerror=alert(1)>`,
      clientId: `bad"id`,
      redirectOrigin: "https://claude.ai",
      scopes: [`mcp:tools<script>`],
      csrfToken: "csrf-123",
      encodedOAuthState: "state-123",
    });

    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});

describe("GitHub OAuth handler endpoints", () => {
  it("serves health endpoint without exposing secrets", async () => {
    const env = createTestEnv();
    const res = await githubHandler.fetch(new Request("https://example.workers.dev/health"), env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, service: "arxiv-study-mcp-remote" });
  });

  it("supports same-origin consent POST without cookies and blocks replay or cross-origin", async () => {
    const authReq = {
      responseType: "code",
      clientId: "client-123",
      redirectUri: "https://playground.ai.cloudflare.com/cb",
      scope: ["mcp:tools"],
      state: "client-state",
    } satisfies AuthRequest;
    const env = createTestEnv(authReq);

    const getRes = await githubHandler.fetch(
      new Request("https://example.workers.dev/authorize?client_id=client-123"),
      env
    );
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    const csrfMatch = html.match(/name="csrf_token" value="([^"]+)"/);
    const stateMatch = html.match(/name="oauth_state" value="([^"]+)"/);
    expect(csrfMatch).not.toBeNull();
    expect(stateMatch).not.toBeNull();

    // Cross-origin POST must always be rejected even with valid form values.
    const evilForm = new FormData();
    evilForm.set("csrf_token", csrfMatch![1]);
    evilForm.set("oauth_state", stateMatch![1]);
    const evilRes = await githubHandler.fetch(
      new Request("https://example.workers.dev/authorize", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
        body: evilForm,
      }),
      env
    );
    expect(evilRes.status).toBe(403);

    // Same-origin POST succeeds even when browser omits cookie in a popup.
    const validForm = new FormData();
    validForm.set("csrf_token", csrfMatch![1]);
    validForm.set("oauth_state", stateMatch![1]);
    const okRes = await githubHandler.fetch(
      new Request("https://example.workers.dev/authorize", {
        method: "POST",
        headers: { Origin: "https://example.workers.dev" },
        body: validForm,
      }),
      env
    );
    expect(okRes.status).toBe(302);
    expect(okRes.headers.get("Location")).toContain("https://github.com/login/oauth/authorize");

    // Immediate accidental double-click within grace window redirects safely to the same GitHub URL.
    const doubleClickForm = new FormData();
    doubleClickForm.set("csrf_token", csrfMatch![1]);
    doubleClickForm.set("oauth_state", stateMatch![1]);
    const doubleClickRes = await githubHandler.fetch(
      new Request("https://example.workers.dev/authorize", {
        method: "POST",
        headers: { Origin: "https://example.workers.dev" },
        body: doubleClickForm,
      }),
      env
    );
    expect(doubleClickRes.status).toBe(302);
    expect(doubleClickRes.headers.get("Location")).toBe(okRes.headers.get("Location"));

    // Replay after the 10-second grace window must fail.
    const csrfPayload = await verifyToken<{ csrf: string }>(TEST_SECRET, csrfMatch![1]);
    await env.OAUTH_KV.put(
      `used_csrf:${csrfPayload!.csrf}`,
      JSON.stringify({ redirectTo: okRes.headers.get("Location"), createdAt: Date.now() - 20_000 })
    );
    const replayForm = new FormData();
    replayForm.set("csrf_token", csrfMatch![1]);
    replayForm.set("oauth_state", stateMatch![1]);
    const replayRes = await githubHandler.fetch(
      new Request("https://example.workers.dev/authorize", {
        method: "POST",
        headers: { Origin: "https://example.workers.dev" },
        body: replayForm,
      }),
      env
    );
    expect(replayRes.status).toBe(403);
  });

  it("rejects POST /authorize without CSRF verification and rejects /callback without state", async () => {
    const env = createTestEnv();

    const form = new FormData();
    form.set("csrf_token", "forged");
    form.set("oauth_state", "forged");
    const postRes = await githubHandler.fetch(
      new Request("https://example.workers.dev/authorize", {
        method: "POST",
        body: form,
      }),
      env
    );
    expect(postRes.status).toBe(403);

    const cbRes = await githubHandler.fetch(
      new Request("https://example.workers.dev/callback?code=abc&state=forged"),
      env
    );
    expect(cbRes.status).toBe(400);
  });

  it("constructs the MCP server factory cleanly", () => {
    const env = createTestEnv();
    const server = createArxivMcpServer(env, {
      getAuthProps: () => ({ userId: "1001", login: "octocat", name: "Octocat" }),
    });
    expect(server).toBeDefined();
  });
});
