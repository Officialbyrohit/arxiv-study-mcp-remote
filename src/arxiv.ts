import { normalizeArxivId, normalizeCategory, stripArxivVersion } from "./schemas";
import type { PaperSummary, SearchPapersResult, SortBy } from "./types";

export const ARXIV_API_URL = "https://export.arxiv.org/api/query";
export const DEFAULT_USER_AGENT = "arxiv-study-mcp-remote/0.1.0 (cloudflare-worker)";
const MAX_RESPONSE_BYTES = 2_000_000;
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_CACHE_TTL_MS = 300_000;
const MAX_CACHE_ENTRIES = 128;

export class ArxivClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArxivClientError";
  }
}

export class ArxivNotFoundError extends ArxivClientError {
  constructor(message: string) {
    super(message);
    this.name = "ArxivNotFoundError";
  }
}

export function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const codePoint = entity.startsWith("#x")
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : `&${entity};`;
      }
    }
  });
}

function cleanText(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  return decodeXmlEntities(raw).replace(/\s+/g, " ").trim();
}

function extractTagText(block: string, tagName: string): string {
  const match = block.match(new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, "i"));
  return cleanText(match?.[1]);
}

function parseAttributes(tagAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(tagAttrs)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function extractArxivIdFromUrl(entryId: string): string {
  const marker = "/abs/";
  const idx = entryId.indexOf(marker);
  const rawId = idx >= 0 ? entryId.slice(idx + marker.length) : entryId.slice(entryId.lastIndexOf("/") + 1);
  return normalizeArxivId(rawId);
}

export function parseAtomFeed(xmlText: string): { totalResults: number; papers: PaperSummary[] } {
  const byteLength = new TextEncoder().encode(xmlText).byteLength;
  if (byteLength > MAX_RESPONSE_BYTES) {
    throw new ArxivClientError("arXiv response exceeded maximum allowed payload size.");
  }
  if (!/<feed[\s>]/i.test(xmlText)) {
    throw new ArxivClientError("Failed to parse XML returned by arXiv API.");
  }

  const totalMatch = xmlText.match(/<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/i);
  const totalResults = totalMatch ? Number.parseInt(totalMatch[1], 10) : 0;

  const papers: PaperSummary[] = [];
  const entryRe = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
  let entryMatch: RegExpExecArray | null;

  while ((entryMatch = entryRe.exec(xmlText)) !== null) {
    const entry = entryMatch[1];
    const entryId = extractTagText(entry, "id");
    const title = extractTagText(entry, "title");

    if (title === "Error") {
      const detail = extractTagText(entry, "summary") || "Unknown arXiv API error.";
      throw new ArxivClientError(`arXiv API returned an error: ${detail}`);
    }

    if (!entryId) {
      continue;
    }

    let arxivId: string;
    try {
      arxivId = extractArxivIdFromUrl(entryId);
    } catch {
      continue;
    }

    const authors: string[] = [];
    const authorRe = /<author(?:\s[^>]*)?>([\s\S]*?)<\/author>/gi;
    let authorMatch: RegExpExecArray | null;
    while ((authorMatch = authorRe.exec(entry)) !== null) {
      const name = extractTagText(authorMatch[1], "name");
      if (name) {
        authors.push(name);
      }
    }

    const categories: string[] = [];
    const catRe = /<category\s+([^>]*?)\/?>/gi;
    let catMatch: RegExpExecArray | null;
    while ((catMatch = catRe.exec(entry)) !== null) {
      const attrs = parseAttributes(catMatch[1]);
      if (attrs.term?.trim()) {
        categories.push(attrs.term.trim());
      }
    }

    let absUrl = `https://arxiv.org/abs/${arxivId}`;
    let pdfUrl = `https://arxiv.org/pdf/${arxivId}`;
    const linkRe = /<link\s+([^>]*?)\/?>/gi;
    let linkMatch: RegExpExecArray | null;
    while ((linkMatch = linkRe.exec(entry)) !== null) {
      const attrs = parseAttributes(linkMatch[1]);
      const href = attrs.href?.trim();
      if (!href) {
        continue;
      }
      if (attrs.rel === "alternate") {
        absUrl = href;
      } else if (attrs.title === "pdf") {
        pdfUrl = href;
      }
    }

    papers.push({
      arxivId,
      title: title || "(Untitled)",
      authors,
      published: extractTagText(entry, "published"),
      updated: extractTagText(entry, "updated"),
      categories,
      summary: extractTagText(entry, "summary"),
      absUrl,
      pdfUrl,
    });
  }

  return { totalResults, papers };
}

export interface ArxivClientOptions {
  fetchFn?: typeof fetch;
  userAgent?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
}

export class ArxivClient {
  private readonly fetchFn: typeof fetch;
  private readonly userAgent: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, { expiresAt: number; value: unknown }>();

  constructor(options: ArxivClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.userAgent = options.userAgent?.trim() || DEFAULT_USER_AGENT;
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private cacheGet<T>(key: string): T | null {
    if (this.cacheTtlMs <= 0) {
      return null;
    }
    const entry = this.cache.get(key);
    if (!entry) {
      return null;
    }
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value as T;
  }

  private cacheSet(key: string, value: unknown): void {
    if (this.cacheTtlMs <= 0) {
      return;
    }
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, { expiresAt: Date.now() + this.cacheTtlMs, value });
  }

  private cachePaper(paper: PaperSummary): void {
    this.cacheSet(`paper:${paper.arxivId}`, paper);
    const baseId = stripArxivVersion(paper.arxivId);
    if (baseId !== paper.arxivId) {
      this.cacheSet(`paper:${baseId}`, paper);
    }
  }

  private async fetchXml(params: Record<string, string>): Promise<string> {
    const url = new URL(ARXIV_API_URL);
    for (const [key, val] of Object.entries(params)) {
      url.searchParams.set(key, val);
    }

    let response: Response;
    try {
      response = await this.fetchFn(url.toString(), {
        method: "GET",
        headers: {
          "User-Agent": this.userAgent,
          Accept: "application/atom+xml, application/xml;q=0.9, text/xml;q=0.8",
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new ArxivClientError("arXiv API request timed out. Please try again shortly.");
      }
      throw new ArxivClientError("Could not reach the arXiv API due to a network error.");
    }

    if (!response.ok) {
      throw new ArxivClientError(`arXiv API returned HTTP ${response.status}.`);
    }

    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
      throw new ArxivClientError("arXiv response exceeded maximum allowed payload size.");
    }
    return text;
  }

  async searchPapers(
    query: string,
    options: { maxResults?: number; category?: string; sortBy?: SortBy } = {}
  ): Promise<SearchPapersResult> {
    const cleanedQuery = query.trim().replace(/\s+/g, " ");
    if (cleanedQuery.length < 2) {
      throw new Error("Search query must be at least 2 characters.");
    }
    const maxResults = options.maxResults ?? 5;
    if (maxResults < 1 || maxResults > 20) {
      throw new Error("maxResults must be between 1 and 20.");
    }
    const sortBy = options.sortBy ?? "relevance";
    const cleanedCategory = normalizeCategory(options.category);

    const cacheKey = `search:${cleanedQuery}|${cleanedCategory ?? ""}|${maxResults}|${sortBy}`;
    const cached = this.cacheGet<SearchPapersResult>(cacheKey);
    if (cached) {
      return cached;
    }

    const safeTerms = cleanedQuery.replace(/"/g, "");
    let searchExpr = `all:${safeTerms}`;
    if (cleanedCategory) {
      searchExpr = `cat:${cleanedCategory} AND (${searchExpr})`;
    }

    const xmlText = await this.fetchXml({
      search_query: searchExpr,
      start: "0",
      max_results: String(maxResults),
      sortBy,
      sortOrder: "descending",
    });

    const { totalResults, papers } = parseAtomFeed(xmlText);
    for (const paper of papers) {
      this.cachePaper(paper);
    }

    const result: SearchPapersResult = {
      query: cleanedQuery,
      category: cleanedCategory,
      totalResults,
      papers,
    };
    this.cacheSet(cacheKey, result);
    return result;
  }

  async getPaper(rawArxivId: string): Promise<PaperSummary> {
    const normalizedId = normalizeArxivId(rawArxivId);
    const cached = this.cacheGet<PaperSummary>(`paper:${normalizedId}`);
    if (cached) {
      return cached;
    }

    const xmlText = await this.fetchXml({
      id_list: normalizedId,
      max_results: "1",
    });
    const { papers } = parseAtomFeed(xmlText);
    if (papers.length === 0) {
      throw new ArxivNotFoundError(`No paper found on arXiv for ID '${normalizedId}'.`);
    }

    const paper = papers[0];
    this.cachePaper(paper);
    return paper;
  }
}
