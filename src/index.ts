import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { githubHandler } from "./github-handler";
import { createArxivMcpServer } from "./mcp-server";
import type { Env } from "./types";

function resolveResourceUrl(request: Request, env: Env): string {
  const configured = env.MCP_RESOURCE?.trim();
  if (configured && !configured.includes("<your-subdomain>")) {
    return configured;
  }
  return `${new URL(request.url).origin}/mcp`;
}

export function createOAuthWorker(resourceUrl: string): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch(request: Request, env: Env, ctx: ExecutionContext) {
        const handler = createMcpHandler(() => createArxivMcpServer(env));
        return handler(request, env, ctx);
      },
    },
    defaultHandler: {
      fetch(request: Request, env: Env, ctx: ExecutionContext) {
        return githubHandler.fetch(request, env, ctx);
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: ["mcp:tools"],
    resourceMetadata: {
      resource: resourceUrl,
      scopes_supported: ["mcp:tools"],
    },
  });
}

let cachedResourceUrl: string | null = null;
let cachedProvider: OAuthProvider<Env> | null = null;

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response {
    const resourceUrl = resolveResourceUrl(request, env);
    if (!cachedProvider || cachedResourceUrl !== resourceUrl) {
      cachedProvider = createOAuthWorker(resourceUrl);
      cachedResourceUrl = resourceUrl;
    }
    return cachedProvider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
