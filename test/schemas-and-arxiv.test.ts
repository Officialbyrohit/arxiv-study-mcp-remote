import { describe, expect, it } from "vitest";
import { ArxivClient, ArxivClientError, ArxivNotFoundError, parseAtomFeed } from "../src/arxiv";
import {
  normalizeArxivId,
  normalizeCategory,
  normalizeTags,
} from "../src/schemas";

const SAMPLE_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <opensearch:totalResults>1</opensearch:totalResults>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <updated>2023-08-02T00:41:18Z</updated>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All &amp; You
      Need</title>
    <summary>Sequence transduction models &lt;test&gt; without recurrence.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <link href="http://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
  </entry>
</feed>`;

const EMPTY_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <opensearch:totalResults>0</opensearch:totalResults>
</feed>`;

const ERROR_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>Error</title>
    <summary>incorrect id format for 1234</summary>
  </entry>
</feed>`;

describe("schemas validation", () => {
  it("normalizes valid arXiv IDs and URLs", () => {
    expect(normalizeArxivId("1706.03762")).toBe("1706.03762");
    expect(normalizeArxivId("1706.03762v7")).toBe("1706.03762v7");
    expect(normalizeArxivId("arxiv:2303.08774")).toBe("2303.08774");
    expect(normalizeArxivId("https://arxiv.org/abs/1706.03762")).toBe("1706.03762");
    expect(normalizeArxivId("https://arxiv.org/pdf/1706.03762v7.pdf")).toBe("1706.03762v7");
    expect(normalizeArxivId("hep-th/9901001")).toBe("hep-th/9901001");
  });

  it("rejects empty, traversal, and injection IDs", () => {
    for (const bad of [
      "",
      "   ",
      "../etc/passwd",
      "1706.03762?foo=bar",
      "https://evil.example/abs/1706.03762",
      "1706.03762; DROP TABLE papers;",
      "not-an-arxiv-id",
    ]) {
      expect(() => normalizeArxivId(bad)).toThrow();
    }
  });

  it("validates categories and tags", () => {
    expect(normalizeCategory(" cs.CL ")).toBe("cs.CL");
    expect(normalizeCategory("")).toBeNull();
    expect(() => normalizeCategory("cs.CL; DROP")).toThrow();

    expect(normalizeTags([" NLP ", "transformers", "nlp", ""])).toEqual(["nlp", "transformers"]);
    expect(() => normalizeTags(["bad tag spaces"])).toThrow();
    expect(() => normalizeTags(Array.from({ length: 11 }, (_, i) => `tag${i}`))).toThrow();
  });
});

describe("ArxivClient", () => {
  it("sends User-Agent, decodes XML, and caches search + paper lookups", async () => {
    let calls = 0;
    let userAgent = "";

    const mockFetch: typeof fetch = async (_input, init) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      userAgent = headers.get("User-Agent") ?? "";
      return new Response(SAMPLE_FEED, { status: 200 });
    };

    const client = new ArxivClient({ fetchFn: mockFetch, userAgent: "test-remote/1.0" });
    const searchRes = await client.searchPapers("attention", { category: "cs.CL", maxResults: 3 });
    const cachedSearch = await client.searchPapers("attention", { category: "cs.CL", maxResults: 3 });
    const paper = await client.getPaper("1706.03762");

    expect(calls).toBe(1);
    expect(userAgent).toBe("test-remote/1.0");
    expect(cachedSearch).toEqual(searchRes);
    expect(paper.arxivId).toBe("1706.03762v7");
    expect(paper.title).toBe("Attention Is All & You Need");
    expect(paper.summary).toContain("<test>");
    expect(paper.authors).toEqual(["Ashish Vaswani", "Noam Shazeer"]);
  });

  it("handles missing papers, API errors, HTTP failures, and invalid XML", async () => {
    const notFoundClient = new ArxivClient({
      fetchFn: async () => new Response(EMPTY_FEED, { status: 200 }),
    });
    await expect(notFoundClient.getPaper("9999.99999")).rejects.toBeInstanceOf(ArxivNotFoundError);

    const apiErrorClient = new ArxivClient({
      fetchFn: async () => new Response(ERROR_FEED, { status: 200 }),
    });
    await expect(apiErrorClient.searchPapers("transformers")).rejects.toThrow(/incorrect id format/);

    const httpErrorClient = new ArxivClient({
      fetchFn: async () => new Response("Unavailable", { status: 503 }),
    });
    await expect(httpErrorClient.searchPapers("transformers")).rejects.toBeInstanceOf(ArxivClientError);

    expect(() => parseAtomFeed("<not-feed/>")).toThrow(/parse XML/);
  });
});
