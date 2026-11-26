# arXiv Study Assistant — Remote MCP Server (Cloudflare Workers + KV + GitHub OAuth)

A 100% free, always-on **Remote Model Context Protocol (MCP)** server running on **Cloudflare Workers** with **Streamable HTTP**, **GitHub OAuth 2.1**, and per-user isolated **Cloudflare KV** persistence.

## Architecture

```mermaid
flowchart LR
    Client["Web AI Host (Claude.ai / Playground / Remote Client)"]
    OAuth["OAuthProvider (@cloudflare/workers-oauth-provider)"]
    Auth["github-handler.ts (Hono + GitHub OAuth + HMAC CSRF)"]
    MCP["mcp-server.ts (createMcpHandler + McpServer)"]
    KV["Cloudflare KV (OAUTH_KV + User-Scoped STUDY_KV)"]
    Arxiv["export.arxiv.org (HTTPS Atom API)"]

    Client <-->|"HTTPS Streamable HTTP (/mcp) + OAuth 2.1"| OAuth
    OAuth -->|"/authorize, /callback, /health"| Auth
    OAuth -->|"/mcp (valid Bearer token)"| MCP
    OAuth <--> KV
    MCP <--> KV
    MCP --> Arxiv
```

## Capabilities

### Tools (6)
| Tool | Purpose | Annotations |
| :--- | :--- | :--- |
| `search_papers` | Search arXiv by keywords, category, and sort order | Read-only, open-world |
| `get_paper_details` | Fetch full metadata and abstract by arXiv ID or URL | Read-only, open-world |
| `save_paper` | Fetch paper metadata and save to your private KV reading list | Idempotent, open-world |
| `update_study_note` | Update status (`to_read`, `reading`, `completed`), tags, or notes | Idempotent, local-only |
| `list_saved_papers` | List your saved papers with optional status/tag filters | Read-only, local-only |
| `remove_saved_paper` | Delete a paper from your private KV reading list | Destructive, local-only |

### Resources & Prompts
* **Resources:** `reading-list://all` (JSON) and `reading-list://paper/{+arxivId}` (Markdown study card).
* **Prompts:** `summarize_paper_for_exam` and `compare_two_papers`.

## Security Controls
* **OAuth 2.1 + PKCE:** Every `/mcp` request requires a valid OAuth token issued by `@cloudflare/workers-oauth-provider` after GitHub sign-in (`401` challenge when unauthenticated).
* **Per-User KV Isolation:** Keys are scoped strictly by authenticated GitHub numeric user ID (`user:<id>:paper:<arxivId>`); raw GitHub access tokens are never stored in MCP tool context (`AuthProps`) or exposed to the LLM.
* **CSRF & XSS Hardening:** Signed HMAC-SHA256 OAuth state + `HttpOnly` nonce cookies, HTML escaping on consent UI, and strict CSP headers (`default-src 'none'`).
* **Optional Allowlist:** Set `ALLOWED_GITHUB_LOGINS` (comma-separated usernames) to restrict sign-in to specific GitHub accounts.
* **Strict Input & HTTP Guards:** Zod validation on all inputs, HTTPS-only arXiv requests with `User-Agent`, 15s timeouts, and 2 MB response size caps.

---

## 100% Online Deployment Guide (No Local Node.js Needed)

### Step 1: Create 2 Free Cloudflare KV Namespaces
1. Sign in at `dash.cloudflare.com` (free plan).
2. Go to **Storage & Databases → KV** and create two namespaces:
   * `OAUTH_KV`
   * `STUDY_KV`
3. Copy their Namespace IDs and replace `<REPLACE_WITH_OAUTH_KV_ID>` and `<REPLACE_WITH_STUDY_KV_ID>` in [wrangler.jsonc](wrangler.jsonc).

### Step 2: Upload to a GitHub Repository
1. Create a new repository on `github.com` (e.g. `arxiv-study-mcp-remote`).
2. Upload the contents of `arxiv-study-mcp-remote/` so `package.json`, `wrangler.jsonc`, `src/`, `test/`, and `.github/` sit at the repository root.
3. Wait for the **CI and Deploy** GitHub Action (`test-and-typecheck`) to run `npm install`, `npm run typecheck`, and `npm test` automatically online!

### Step 3: Create Your Free GitHub OAuth App
1. Go to `github.com` → **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Set:
   * **Application name:** `arXiv Study MCP`
   * **Homepage URL:** `https://arxiv-study-mcp-remote.<your-subdomain>.workers.dev`
   * **Authorization callback URL:** `https://arxiv-study-mcp-remote.<your-subdomain>.workers.dev/callback`
   *(You can find `<your-subdomain>` in Cloudflare Workers & Pages overview, and update the URL anytime after first deploy.)*
3. Click **Register application**, generate a **Client Secret**, and save both values.

### Step 4: Deploy via Cloudflare Dashboard (Git Integration) or GitHub Actions
* **Option 1 — Cloudflare Dashboard Git Integration (Simplest):**
  1. In `dash.cloudflare.com`, go to **Workers & Pages → Create → Import a repository** and select your GitHub repo.
  2. Set **Build command** to `npm install && npm run typecheck && npm test` and **Deploy command** to `npx wrangler deploy`.
* **Option 2 — GitHub Actions Deploy:**
  1. In GitHub repo **Settings → Secrets and variables → Actions**, add secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and add repository variable `ENABLE_CF_DEPLOY` = `true`.

### Step 5: Add Worker Secrets & Env Vars in Cloudflare Dashboard
In Cloudflare **Workers & Pages → `arxiv-study-mcp-remote` → Settings → Variables and Secrets**, add:
* **Secrets (Encrypted):**
  * `GITHUB_CLIENT_ID` — from Step 3
  * `GITHUB_CLIENT_SECRET` — from Step 3
  * `COOKIE_ENCRYPTION_KEY` — any random secret string of **32+ characters**
* **Plaintext Variables:**
  * `MCP_RESOURCE` = `https://arxiv-study-mcp-remote.<your-subdomain>.workers.dev/mcp`
  * `ALLOWED_GITHUB_LOGINS` = your GitHub username (or leave blank to let any GitHub user have their own isolated KV reading list)

### Step 6: Connect Online & Test
1. Visit `https://arxiv-study-mcp-remote.<your-subdomain>.workers.dev/health` in your browser → should return `{"ok":true,"service":"arxiv-study-mcp-remote"}`.
2. In **Claude.ai (Web)** → **Settings → Connectors → Add custom connector**, enter:
   `https://arxiv-study-mcp-remote.<your-subdomain>.workers.dev/mcp`
3. Complete the GitHub OAuth sign-in screen and test:
   * *"Search arXiv for 3 cs.CL papers on speculative decoding."*
   * *"Save paper `1706.03762` with tag `transformers` and note `Core baseline`."*
   * *"Show my saved papers and create an exam summary for `1706.03762`."*

---

## Optional Local Development (If You Install Node.js Later)
```powershell
cd arxiv-study-mcp-remote
npm install
npm run typecheck
npm test
copy .dev.vars.example .dev.vars
npm run dev
```
