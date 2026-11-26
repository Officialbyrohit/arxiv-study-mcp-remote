import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export type StudyStatus = "to_read" | "reading" | "completed";
export type SortBy = "relevance" | "lastUpdatedDate" | "submittedDate";

export interface AuthProps extends Record<string, unknown> {
  userId: string;
  login: string;
  name: string;
}

export interface Env {
  OAUTH_KV: KVNamespace;
  STUDY_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  MCP_RESOURCE: string;
  ALLOWED_GITHUB_LOGINS?: string;
  ARXIV_USER_AGENT?: string;
}

export interface PaperSummary {
  arxivId: string;
  title: string;
  authors: string[];
  published: string;
  updated: string;
  categories: string[];
  summary: string;
  absUrl: string;
  pdfUrl: string;
}

export interface SavedPaper {
  arxivId: string;
  title: string;
  authors: string[];
  published: string;
  categories: string[];
  summary: string;
  absUrl: string;
  pdfUrl: string;
  status: StudyStatus;
  tags: string[];
  notes: string;
  savedAt: string;
  updatedAt: string;
}

export interface SearchPapersResult {
  query: string;
  category: string | null;
  totalResults: number;
  papers: PaperSummary[];
}

export interface ReadingListResult {
  count: number;
  statusFilter: StudyStatus | null;
  tagFilter: string | null;
  papers: SavedPaper[];
}
