import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { ArxivClient } from "./arxiv";
import { KvReadingListStore } from "./kv-store";
import {
  ArxivIdInputSchema,
  ListSavedPapersInputSchema,
  SavePaperInputSchema,
  SearchPapersInputSchema,
  UpdateStudyNoteInputSchema,
  normalizeArxivId,
} from "./schemas";
import type { AuthProps, Env, SavedPaper } from "./types";

function formatStudyCard(paper: SavedPaper): string {
  const authors = paper.authors.length > 0 ? paper.authors.join(", ") : "Unknown";
  const categories = paper.categories.length > 0 ? paper.categories.join(", ") : "Uncategorized";
  const tags = paper.tags.length > 0 ? paper.tags.join(", ") : "None";
  const notesBlock = paper.notes || "_No study notes recorded yet._";

  return [
    `# ${paper.title}`,
    "",
    `- **arXiv ID:** \`${paper.arxivId}\``,
    `- **Status:** \`${paper.status}\``,
    `- **Authors:** ${authors}`,
    `- **Categories:** ${categories}`,
    `- **Published:** ${paper.published}`,
    `- **Tags:** ${tags}`,
    `- **Abstract URL:** ${paper.absUrl}`,
    `- **PDF URL:** ${paper.pdfUrl}`,
    "",
    "## Study Notes",
    "",
    notesBlock,
    "",
    "## Abstract",
    "",
    paper.summary,
    "",
  ].join("\n");
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : "Unexpected server error.";
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

export interface ServerDeps {
  arxivClient?: ArxivClient;
  getAuthProps?: () => AuthProps | undefined;
}

export function createArxivMcpServer(env: Env, deps: ServerDeps = {}): McpServer {
  const arxivClient =
    deps.arxivClient ??
    new ArxivClient({
      userAgent: env.ARXIV_USER_AGENT,
    });

  const getProps =
    deps.getAuthProps ??
    (() => {
      const ctx = getMcpAuthContext();
      return ctx?.props as AuthProps | undefined;
    });

  function requireStore(): KvReadingListStore {
    const props = getProps();
    if (!props?.userId) {
      throw new Error("Authentication required: missing verified user context.");
    }
    return new KvReadingListStore(env.STUDY_KV, props.userId);
  }

  const server = new McpServer({
    name: "arxiv-study-mcp-remote",
    version: "0.1.0",
  });

  server.registerTool(
    "search_papers",
    {
      title: "Search arXiv Papers",
      description: "Search arXiv papers by keywords and optional subject category.",
      inputSchema: SearchPapersInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, maxResults, category, sortBy }) => {
      try {
        const result = await arxivClient.searchPapers(query, { maxResults, category, sortBy });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "get_paper_details",
    {
      title: "Get arXiv Paper Details",
      description: "Fetch full metadata and abstract for a single arXiv paper by ID or URL.",
      inputSchema: ArxivIdInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ arxivId }) => {
      try {
        const paper = await arxivClient.getPaper(arxivId);
        return {
          content: [{ type: "text", text: JSON.stringify(paper, null, 2) }],
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "save_paper",
    {
      title: "Save Paper to Reading List",
      description:
        "Fetch an arXiv paper's metadata and save it to your private Cloudflare KV reading list.",
      inputSchema: SavePaperInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ arxivId, status, tags, notes }) => {
      try {
        const store = requireStore();
        const paper = await arxivClient.getPaper(arxivId);
        const saved = await store.savePaper(paper, { status, tags, notes });
        return {
          content: [{ type: "text", text: JSON.stringify(saved, null, 2) }],
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "update_study_note",
    {
      title: "Update Study Note",
      description: "Update study status, tags, or notes for a paper already in your reading list.",
      inputSchema: UpdateStudyNoteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ arxivId, status, tags, notes }) => {
      try {
        const store = requireStore();
        const updated = await store.updatePaper(arxivId, { status, tags, notes });
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "list_saved_papers",
    {
      title: "List Saved Papers",
      description:
        "List papers saved in your private Cloudflare KV reading list, filtered by status or tag.",
      inputSchema: ListSavedPapersInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ status, tag, limit }) => {
      try {
        const store = requireStore();
        const papers = await store.listPapers({ status, tag, limit });
        const result = {
          count: papers.length,
          statusFilter: status ?? null,
          tagFilter: tag?.trim().toLowerCase() || null,
          papers,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "remove_saved_paper",
    {
      title: "Remove Saved Paper",
      description: "Remove a paper from your private Cloudflare KV reading list.",
      inputSchema: ArxivIdInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ arxivId }) => {
      try {
        const store = requireStore();
        const result = await store.deletePaper(arxivId);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerResource(
    "reading-list-all",
    "reading-list://all",
    {
      title: "Saved Reading List",
      description: "JSON snapshot of all papers saved in your private Cloudflare KV reading list.",
      mimeType: "application/json",
    },
    async (uri) => {
      const store = requireStore();
      const papers = await store.listPapers({ limit: 100 });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                count: papers.length,
                statusFilter: null,
                tagFilter: null,
                papers,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    "saved-paper-card",
    new ResourceTemplate("reading-list://paper/{+arxivId}", { list: undefined }),
    {
      title: "Saved Paper Study Card",
      description: "Markdown study card and notes for a saved paper by arXiv ID.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.arxivId)
        ? variables.arxivId.join("/")
        : String(variables.arxivId ?? "");
      const normalizedId = normalizeArxivId(rawId);
      const store = requireStore();
      const paper = await store.getPaper(normalizedId);
      if (!paper) {
        throw new Error(`Paper '${normalizedId}' was not found in your reading list.`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: formatStudyCard(paper),
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "summarize_paper_for_exam",
    {
      title: "Summarize Paper for Exam",
      description: "Create a structured, student-friendly exam study guide for an arXiv paper.",
      argsSchema: z.object({
        arxivId: z.string().min(4).max(120).describe("arXiv ID of the paper to summarize."),
        focus: z
          .string()
          .max(200)
          .optional()
          .describe("Specific focus areas such as intuition, math, or limitations."),
      }),
    },
    async ({ arxivId, focus }) => {
      const cleanId = normalizeArxivId(arxivId);
      const cleanFocus =
        focus?.trim().replace(/\s+/g, " ").slice(0, 200) ||
        "core problem, intuition, key equations, and limitations";

      let contextBlock = `\n\nFirst call \`get_paper_details\` with \`arxivId='${cleanId}'\` to fetch the title and abstract.`;
      const props = getProps();
      if (props?.userId) {
        const saved = await new KvReadingListStore(env.STUDY_KV, props.userId).getPaper(cleanId);
        if (saved) {
          contextBlock = [
            "",
            "",
            "Saved local record:",
            `Title: ${saved.title}`,
            `Authors: ${saved.authors.join(", ")}`,
            `Status: ${saved.status}`,
            `Existing notes: ${saved.notes || "None"}`,
            `Abstract: ${saved.summary}`,
          ].join("\n");
        }
      }

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Create a concise, exam-ready study guide for arXiv paper \`${cleanId}\`.\n` +
                `Focus areas: ${cleanFocus}.\n\n` +
                "Structure the guide with:\n" +
                "1. One-sentence problem statement\n" +
                "2. Key idea / mechanism (intuition first, then formalism)\n" +
                "3. Main results & assumptions\n" +
                "4. Three self-check quiz questions with short answers" +
                contextBlock,
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "compare_two_papers",
    {
      title: "Compare Two Papers",
      description: "Compare two arXiv papers side-by-side on problem, methodology, and trade-offs.",
      argsSchema: z.object({
        firstArxivId: z.string().min(4).max(120).describe("First arXiv paper ID."),
        secondArxivId: z.string().min(4).max(120).describe("Second arXiv paper ID."),
      }),
    },
    async ({ firstArxivId, secondArxivId }) => {
      const firstId = normalizeArxivId(firstArxivId);
      const secondId = normalizeArxivId(secondArxivId);
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Compare arXiv papers \`${firstId}\` and \`${secondId}\`.\n` +
                "Fetch any missing metadata using `get_paper_details` (or check `reading-list://paper/{arxivId}` for saved notes).\n\n" +
                "Provide:\n" +
                "1. A compact comparison table (Goal, Method, Strengths, Limitations)\n" +
                "2. Where the two approaches agree or build on each other\n" +
                "3. When a practitioner or student should prefer one over the other",
            },
          },
        ],
      };
    }
  );

  return server;
}
