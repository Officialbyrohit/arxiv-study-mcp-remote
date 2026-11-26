import type { AuthRequest } from "@cloudflare/workers-oauth-provider";

const STATE_TTL_MS = 10 * 60 * 1000;
const APPROVAL_TTL_SECONDS = 30 * 24 * 60 * 60;

export function isHttpsRequest(request: Request): boolean {
  return new URL(request.url).protocol === "https:";
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(encoded: string): Uint8Array {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importHmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  const trimmed = secret.trim();
  if (trimmed.length < 32) {
    throw new Error("COOKIE_ENCRYPTION_KEY must be at least 32 characters.");
  }
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(trimmed),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage]
  );
}

export async function signToken(secret: string, payload: unknown): Promise<string> {
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret, "sign");
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encodedPayload));
  return `${encodedPayload}.${toBase64Url(new Uint8Array(signature))}`;
}

export async function verifyToken<T>(secret: string, token: string): Promise<T | null> {
  const dotIndex = token.indexOf(".");
  if (dotIndex <= 0 || dotIndex === token.length - 1) {
    return null;
  }
  const encodedPayload = token.slice(0, dotIndex);
  const encodedSig = token.slice(dotIndex + 1);

  try {
    const key = await importHmacKey(secret, "verify");
    const sigBytes = fromBase64Url(encodedSig);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(encodedPayload)
    );
    if (!valid) {
      return null;
    }
    const jsonText = new TextDecoder().decode(fromBase64Url(encodedPayload));
    return JSON.parse(jsonText) as T;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (name) {
      result[name] = decodeURIComponent(val);
    }
  }
  return result;
}

export function buildCookieHeader(
  name: string,
  value: string,
  options: { maxAgeSeconds: number; secure: boolean }
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${options.maxAgeSeconds}`,
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

interface SignedStatePayload {
  oauthReqInfo: AuthRequest;
  txId: string;
  nonce: string;
  exp: number;
}

export function isSameOriginSubmission(request: Request): boolean {
  const expectedOrigin = new URL(request.url).origin;
  const originHeader = request.headers.get("Origin");
  if (originHeader) {
    return originHeader === expectedOrigin;
  }
  return request.headers.get("Sec-Fetch-Site") === "same-origin";
}

export async function createSignedOAuthState(
  secret: string,
  oauthReqInfo: AuthRequest
): Promise<{ stateToken: string; nonce: string; txId: string }> {
  const nonce = crypto.randomUUID();
  const txId = crypto.randomUUID();
  const stateToken = await signToken(secret, {
    oauthReqInfo,
    txId,
    nonce,
    exp: Date.now() + STATE_TTL_MS,
  } satisfies SignedStatePayload);
  return { stateToken, nonce, txId };
}

export async function verifySignedOAuthState(
  secret: string,
  stateToken: string,
  expectedNonce?: string
): Promise<{ oauthReqInfo: AuthRequest; txId: string; nonce: string } | null> {
  const parsed = await verifyToken<SignedStatePayload>(secret, stateToken);
  if (!parsed || typeof parsed.exp !== "number" || Date.now() > parsed.exp) {
    return null;
  }
  if (!parsed.txId || !parsed.nonce || !parsed.oauthReqInfo?.clientId) {
    return null;
  }
  if (expectedNonce && parsed.nonce !== expectedNonce) {
    return null;
  }
  return {
    oauthReqInfo: parsed.oauthReqInfo,
    txId: parsed.txId,
    nonce: parsed.nonce,
  };
}

interface ApprovedClientsCookie {
  approvedClients: string[];
  exp: number;
}

export async function isClientApproved(
  request: Request,
  secret: string,
  clientId: string
): Promise<boolean> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const raw = cookies.mcp_approved_clients;
  if (!raw) {
    return false;
  }
  const parsed = await verifyToken<ApprovedClientsCookie>(secret, raw);
  if (!parsed || Date.now() > parsed.exp || !Array.isArray(parsed.approvedClients)) {
    return false;
  }
  return parsed.approvedClients.includes(clientId);
}

export async function buildApprovedClientCookie(
  request: Request,
  secret: string,
  clientId: string
): Promise<string> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const existing = cookies.mcp_approved_clients
    ? await verifyToken<ApprovedClientsCookie>(secret, cookies.mcp_approved_clients)
    : null;
  const set = new Set<string>(existing?.approvedClients ?? []);
  set.add(clientId);

  const signed = await signToken(secret, {
    approvedClients: Array.from(set).slice(-20),
    exp: Date.now() + APPROVAL_TTL_SECONDS * 1000,
  } satisfies ApprovedClientsCookie);

  return buildCookieHeader("mcp_approved_clients", signed, {
    maxAgeSeconds: APPROVAL_TTL_SECONDS,
    secure: isHttpsRequest(request),
  });
}

export function renderApprovalDialog(params: {
  clientName: string;
  clientId: string;
  redirectOrigin: string;
  scopes: string[];
  csrfToken: string;
  encodedOAuthState: string;
  scriptNonce?: string;
}): string {
  const safeClientName = escapeHtml(params.clientName);
  const safeClientId = escapeHtml(params.clientId);
  const safeOrigin = escapeHtml(params.redirectOrigin);
  const safeNonceAttr = params.scriptNonce ? ` nonce="${escapeHtml(params.scriptNonce)}"` : "";
  const safeScopes =
    params.scopes.length > 0
      ? params.scopes.map((scope) => `<li><code>${escapeHtml(scope)}</code></li>`).join("")
      : "<li><code>mcp:tools</code> (Search arXiv &amp; manage your reading list)</li>";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize arXiv Study Assistant</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 2rem; display: grid; place-items: center; min-height: 100vh; }
    .card { max-width: 460px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 1.75rem; box-shadow: 0 20px 40px rgba(0,0,0,0.35); }
    h1 { font-size: 1.25rem; margin-top: 0; }
    p, li { color: #cbd5e1; line-height: 1.5; font-size: 0.95rem; }
    code { background: #0f172a; padding: 0.15rem 0.4rem; border-radius: 4px; color: #7dd3fc; }
    .actions { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
    button { flex: 1; padding: 0.7rem 1rem; border: 0; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 0.95rem; }
    button:disabled { opacity: 0.65; cursor: wait; }
    .approve { background: #38bdf8; color: #0f172a; }
    .cancel { background: #334155; color: #e2e8f0; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Authorize MCP Client</h1>
    <p><strong>${safeClientName}</strong> (<code>${safeClientId}</code>) is requesting access to your <strong>arXiv Study Assistant</strong> reading list.</p>
    <p>Redirect destination: <code>${safeOrigin}</code></p>
    <p>Requested permissions:</p>
    <ul>${safeScopes}</ul>
    <p>You will sign in with GitHub on the next step so your reading list stays private to your account.</p>
    <form id="consent-form" method="POST" action="/authorize">
      <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
      <input type="hidden" name="oauth_state" value="${escapeHtml(params.encodedOAuthState)}" />
      <div class="actions">
        <button id="cancel-btn" class="cancel" type="button">Cancel</button>
        <button id="approve-btn" class="approve" type="submit">Continue with GitHub</button>
      </div>
    </form>
  </main>
  <script${safeNonceAttr}>
    (function () {
      var form = document.getElementById("consent-form");
      var approveBtn = document.getElementById("approve-btn");
      var cancelBtn = document.getElementById("cancel-btn");
      if (cancelBtn) {
        cancelBtn.addEventListener("click", function () { window.close(); });
      }
      if (form && approveBtn) {
        form.addEventListener("submit", function () {
          approveBtn.disabled = true;
          approveBtn.textContent = "Redirecting to GitHub...";
        });
      }
    })();
  </script>
</body>
</html>`;
}
