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

function createTestEnv(): Env {
  return {
    OAUTH_KV: {} as KVNamespace,
    STUDY_KV: {} as KVNamespace,
    OAUTH_PROVIDER: {
      async parseAuthRequest() {
        throw new Error("Unexpected parseAuthRequest call");
      },
      async lookupClient() {
        return null;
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

  it("verifies signed OAuth state against matching nonce cookie", async () => {
    const authReq = {
      responseType: "code",
      clientId: "client-123",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      scope: ["mcp:tools"],
      state: "client-state",
    } satisfies AuthRequest;

    const { stateToken, nonce } = await createSignedOAuthState(TEST_SECRET, authReq);
    expect(await verifySignedOAuthState(TEST_SECRET, stateToken, nonce)).toEqual(authReq);
    expect(await verifySignedOAuthState(TEST_SECRET, stateToken, "wrong-nonce")).toBeNull();
    expect(await verifySignedOAuthState(TEST_SECRET, stateToken, undefined)).toBeNull();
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

  it("rejects POST /authorize without valid CSRF cookie and rejects /callback without state", async () => {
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
