import { z } from "zod";

export const STUDY_STATUSES = ["to_read", "reading", "completed"] as const;
export const SORT_OPTIONS = ["relevance", "lastUpdatedDate", "submittedDate"] as const;

export const MAX_TAGS = 10;
export const MAX_NOTES_LENGTH = 4000;

const ARXIV_ID_RE = /^(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/;
const ARXIV_URL_PREFIX_RE = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\//i;
const CATEGORY_RE = /^[a-zA-Z-]+(?:\.[a-zA-Z-]+)?$/;
const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const VERSION_SUFFIX_RE = /v\d+$/;
const USER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function normalizeUserId(raw: string): string {
  const value = raw.trim();
  if (!USER_ID_RE.test(value)) {
    throw new Error("Invalid authenticated user identifier.");
  }
  return value;
}

export function normalizeArxivId(raw: string): string {
  let value = raw.trim();
  if (!value) {
    throw new Error("arXiv ID must not be empty.");
  }

  if (value.toLowerCase().startsWith("arxiv:")) {
    value = value.slice(6).trim();
  }

  if (ARXIV_URL_PREFIX_RE.test(value)) {
    value = value.replace(ARXIV_URL_PREFIX_RE, "");
    if (value.toLowerCase().endsWith(".pdf")) {
      value = value.slice(0, -4);
    }
  }

  value = value.replace(/^\/+|\/+$/g, "");

  if (value.includes("..") || /[?&#\\\s]/.test(value)) {
    throw new Error(`Invalid arXiv ID format: ${raw}`);
  }

  if (!ARXIV_ID_RE.test(value)) {
    throw new Error(
      `Invalid arXiv ID '${raw}'. Expected format like '1706.03762', '1706.03762v7', or 'hep-th/9901001'.`
    );
  }

  return value;
}

export function stripArxivVersion(arxivId: string): string {
  return arxivId.replace(VERSION_SUFFIX_RE, "");
}

export function hasArxivVersion(arxivId: string): boolean {
  return VERSION_SUFFIX_RE.test(arxivId);
}

export function normalizeCategory(category?: string | null): string | null {
  if (!category) {
    return null;
  }
  const cleaned = category.trim();
  if (!cleaned) {
    return null;
  }
  if (!CATEGORY_RE.test(cleaned)) {
    throw new Error(
      `Invalid arXiv category '${category}'. Expected codes like 'cs.AI', 'cs.CL', or 'math'.`
    );
  }
  return cleaned;
}

export function normalizeTags(tags?: string[] | null): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const rawTag of tags) {
    const tag = rawTag.trim().toLowerCase();
    if (!tag) {
      continue;
    }
    if (!TAG_RE.test(tag)) {
      throw new Error(
        `Invalid tag '${rawTag}'. Use 1-32 lowercase letters, digits, '.', '_', or '-'.`
      );
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      cleaned.push(tag);
    }
  }
  if (cleaned.length > MAX_TAGS) {
    throw new Error(`At most ${MAX_TAGS} tags are allowed per paper.`);
  }
  return cleaned;
}

export function normalizeNotes(notes: string): string {
  const trimmed = notes.trim();
  if (trimmed.length > MAX_NOTES_LENGTH) {
    throw new Error(`Notes must be at most ${MAX_NOTES_LENGTH} characters.`);
  }
  return trimmed;
}

export const SearchPapersInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(2, "Search query must be at least 2 characters.")
    .max(200, "Search query must be at most 200 characters.")
    .describe("Keywords, paper title, or topic to search across arXiv."),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(5)
    .describe("Maximum number of matching papers to return (1-20)."),
  category: z
    .string()
    .max(32)
    .optional()
    .describe("Optional arXiv category filter such as 'cs.CL', 'cs.LG', or 'stat.ML'."),
  sortBy: z
    .enum(SORT_OPTIONS)
    .default("relevance")
    .describe("Sort order: 'relevance', 'lastUpdatedDate', or 'submittedDate'."),
});

export const ArxivIdInputSchema = z.object({
  arxivId: z
    .string()
    .trim()
    .min(4)
    .max(120)
    .describe("arXiv ID or URL (e.g. '1706.03762' or 'https://arxiv.org/abs/1706.03762')."),
});

export const SavePaperInputSchema = z.object({
  arxivId: z
    .string()
    .trim()
    .min(4)
    .max(120)
    .describe("arXiv ID or URL of the paper to save to your cloud reading list."),
  status: z
    .enum(STUDY_STATUSES)
    .default("to_read")
    .describe("Initial study status: 'to_read', 'reading', or 'completed'."),
  tags: z
    .array(z.string().max(32))
    .max(MAX_TAGS)
    .optional()
    .describe("Optional list of short study tags (e.g. ['transformers', 'nlp'])."),
  notes: z
    .string()
    .max(MAX_NOTES_LENGTH)
    .default("")
    .describe("Optional initial study notes or summary points."),
});

export const UpdateStudyNoteInputSchema = z.object({
  arxivId: z
    .string()
    .trim()
    .min(4)
    .max(120)
    .describe("arXiv ID of a paper already saved in your reading list."),
  status: z
    .enum(STUDY_STATUSES)
    .optional()
    .describe("Updated study status: 'to_read', 'reading', or 'completed'."),
  tags: z
    .array(z.string().max(32))
    .max(MAX_TAGS)
    .optional()
    .describe("Replacement list of study tags (omit to keep existing tags)."),
  notes: z
    .string()
    .max(MAX_NOTES_LENGTH)
    .optional()
    .describe("Replacement study notes text (omit to keep existing notes)."),
});

export const ListSavedPapersInputSchema = z.object({
  status: z
    .enum(STUDY_STATUSES)
    .optional()
    .describe("Optional status filter: 'to_read', 'reading', or 'completed'."),
  tag: z
    .string()
    .max(32)
    .optional()
    .describe("Optional tag filter (e.g. 'transformers')."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum number of saved papers to return (1-100)."),
});
