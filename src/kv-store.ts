import {
  hasArxivVersion,
  normalizeArxivId,
  normalizeNotes,
  normalizeTags,
  normalizeUserId,
  stripArxivVersion,
} from "./schemas";
import type { PaperSummary, SavedPaper, StudyStatus } from "./types";

export class PaperNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaperNotFoundError";
  }
}

export class KvReadingListStore {
  private readonly kv: KVNamespace;
  private readonly userId: string;

  constructor(kv: KVNamespace, userId: string) {
    this.kv = kv;
    this.userId = normalizeUserId(userId);
  }

  private userPrefix(): string {
    return `user:${this.userId}:paper:`;
  }

  private keyFor(arxivId: string): string {
    return `${this.userPrefix()}${arxivId}`;
  }

  private async findSavedPaper(rawArxivId: string): Promise<SavedPaper | null> {
    const normalized = normalizeArxivId(rawArxivId);
    const exact = await this.kv.get<SavedPaper>(this.keyFor(normalized), "json");
    if (exact) {
      return exact;
    }

    if (!hasArxivVersion(normalized)) {
      const listing = await this.kv.list({ prefix: this.keyFor(`${normalized}v`) });
      if (listing.keys.length > 0) {
        const candidates = await Promise.all(
          listing.keys.map((entry) => this.kv.get<SavedPaper>(entry.name, "json"))
        );
        const valid = candidates.filter((item): item is SavedPaper => item !== null);
        valid.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return valid[0] ?? null;
      }
      return null;
    }

    const baseId = stripArxivVersion(normalized);
    return this.kv.get<SavedPaper>(this.keyFor(baseId), "json");
  }

  async savePaper(
    paper: PaperSummary,
    options: { status?: StudyStatus; tags?: string[]; notes?: string } = {}
  ): Promise<SavedPaper> {
    const status = options.status ?? "to_read";
    const cleanedTags = normalizeTags(options.tags);
    const cleanedNotes = normalizeNotes(options.notes ?? "");
    const now = new Date().toISOString();

    const existing = await this.findSavedPaper(paper.arxivId);
    const targetId = existing?.arxivId ?? paper.arxivId;
    const savedAt = existing?.savedAt ?? now;

    const record: SavedPaper = {
      arxivId: targetId,
      title: paper.title,
      authors: paper.authors,
      published: paper.published,
      categories: paper.categories,
      summary: paper.summary,
      absUrl: paper.absUrl,
      pdfUrl: paper.pdfUrl,
      status,
      tags: cleanedTags,
      notes: cleanedNotes,
      savedAt,
      updatedAt: now,
    };

    await this.kv.put(this.keyFor(targetId), JSON.stringify(record));
    return record;
  }

  async updatePaper(
    rawArxivId: string,
    updates: { status?: StudyStatus; tags?: string[]; notes?: string }
  ): Promise<SavedPaper> {
    if (updates.status === undefined && updates.tags === undefined && updates.notes === undefined) {
      throw new Error("Provide at least one of status, tags, or notes to update.");
    }

    const existing = await this.findSavedPaper(rawArxivId);
    if (!existing) {
      const normalized = normalizeArxivId(rawArxivId);
      throw new PaperNotFoundError(
        `Paper '${normalized}' is not in your reading list yet. Save it first using save_paper.`
      );
    }

    const updated: SavedPaper = {
      ...existing,
      status: updates.status ?? existing.status,
      tags: updates.tags !== undefined ? normalizeTags(updates.tags) : existing.tags,
      notes: updates.notes !== undefined ? normalizeNotes(updates.notes) : existing.notes,
      updatedAt: new Date().toISOString(),
    };

    await this.kv.put(this.keyFor(existing.arxivId), JSON.stringify(updated));
    return updated;
  }

  async getPaper(rawArxivId: string): Promise<SavedPaper | null> {
    return this.findSavedPaper(rawArxivId);
  }

  async listPapers(
    filters: { status?: StudyStatus; tag?: string; limit?: number } = {}
  ): Promise<SavedPaper[]> {
    const limit = filters.limit ?? 20;
    if (limit < 1 || limit > 100) {
      throw new Error("limit must be between 1 and 100.");
    }
    const normalizedTag =
      filters.tag && filters.tag.trim() ? normalizeTags([filters.tag])[0] : null;

    const allKeys: KVNamespaceListKey<unknown>[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix: this.userPrefix(), cursor });
      allKeys.push(...page.keys);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);

    const records = await Promise.all(
      allKeys.map((entry) => this.kv.get<SavedPaper>(entry.name, "json"))
    );

    let papers = records.filter((item): item is SavedPaper => item !== null);
    if (filters.status) {
      papers = papers.filter((paper) => paper.status === filters.status);
    }
    if (normalizedTag) {
      papers = papers.filter((paper) => paper.tags.includes(normalizedTag));
    }

    papers.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return papers.slice(0, limit);
  }

  async deletePaper(rawArxivId: string): Promise<{ arxivId: string; deleted: boolean }> {
    const normalized = normalizeArxivId(rawArxivId);
    const existing = await this.findSavedPaper(normalized);
    if (!existing) {
      return { arxivId: normalized, deleted: false };
    }
    await this.kv.delete(this.keyFor(existing.arxivId));
    return { arxivId: existing.arxivId, deleted: true };
  }
}
