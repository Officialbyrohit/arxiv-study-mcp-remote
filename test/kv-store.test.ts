import { describe, expect, it } from "vitest";
import { KvReadingListStore, PaperNotFoundError } from "../src/kv-store";
import type { PaperSummary } from "../src/types";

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
    async list(options?: { prefix?: string; cursor?: string }) {
      const prefix = options?.prefix ?? "";
      const keys = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return {
        keys,
        list_complete: true,
        cacheStatus: null,
      };
    },
  } as unknown as KVNamespace;
}

const SAMPLE_PAPER: PaperSummary = {
  arxivId: "1706.03762v7",
  title: "Attention Is All You Need",
  authors: ["Ashish Vaswani"],
  published: "2017-06-12T17:57:34Z",
  updated: "2023-08-02T00:41:18Z",
  categories: ["cs.CL"],
  summary: "Transformer architecture.",
  absUrl: "https://arxiv.org/abs/1706.03762v7",
  pdfUrl: "https://arxiv.org/pdf/1706.03762v7",
};

describe("KvReadingListStore", () => {
  it("supports CRUD and version-agnostic lookup", async () => {
    const kv = createMockKv();
    const store = new KvReadingListStore(kv, "1001");

    const saved = await store.savePaper(SAMPLE_PAPER, {
      status: "to_read",
      tags: ["Transformers", "nlp"],
      notes: "Read section 3.2",
    });
    expect(saved.tags).toEqual(["transformers", "nlp"]);

    const fetched = await store.getPaper("1706.03762");
    expect(fetched?.arxivId).toBe("1706.03762v7");

    const updated = await store.updatePaper("1706.03762", {
      status: "reading",
      notes: "Checked scaled dot-product attention.",
    });
    expect(updated.status).toBe("reading");

    const filtered = await store.listPapers({ status: "reading", tag: "nlp" });
    expect(filtered).toHaveLength(1);
    expect(await store.listPapers({ status: "completed" })).toHaveLength(0);

    const deleted = await store.deletePaper("1706.03762");
    expect(deleted).toEqual({ arxivId: "1706.03762v7", deleted: true });
    expect(await store.getPaper("1706.03762")).toBeNull();
  });

  it("isolates reading lists strictly per authenticated user", async () => {
    const kv = createMockKv();
    const aliceStore = new KvReadingListStore(kv, "1001");
    const bobStore = new KvReadingListStore(kv, "2002");

    await aliceStore.savePaper(SAMPLE_PAPER, { notes: "Alice private note" });

    expect(await bobStore.listPapers()).toHaveLength(0);
    expect(await bobStore.getPaper("1706.03762")).toBeNull();
    expect(await bobStore.deletePaper("1706.03762")).toEqual({
      arxivId: "1706.03762",
      deleted: false,
    });
    await expect(bobStore.updatePaper("1706.03762", { status: "completed" })).rejects.toBeInstanceOf(
      PaperNotFoundError
    );

    await bobStore.savePaper(SAMPLE_PAPER, { notes: "Bob private note" });
    expect((await aliceStore.getPaper("1706.03762"))?.notes).toBe("Alice private note");
    expect((await bobStore.getPaper("1706.03762"))?.notes).toBe("Bob private note");
  });

  it("rejects malicious user IDs", () => {
    const kv = createMockKv();
    expect(() => new KvReadingListStore(kv, "../other")).toThrow();
    expect(() => new KvReadingListStore(kv, "user:123")).toThrow();
  });
});
