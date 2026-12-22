// Unit and integration tests for unlinked mentions in Backlinks and Outgoing links.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootCore, type Core } from "./helpers/core";
import { BacklinksView, OutgoingLinksView, dedupeMentions, findUnlinkedMentions, linkMention } from "../src/app/core/links";

let c: Core | null = null;
afterEach(async () => { await c?.dispose(); c = null; });

const side = async <T>(core: Core, type: string) =>
  (await core.app.workspace.ensureSideLeaf(type, "right", { active: true })).view as unknown as T;
const openMd = async (core: Core, filePath: string) => {
  const leaf = core.app.workspace.getLeaf("tab");
  await leaf.openFile(core.app.vault.getFileByPath(filePath)!, { active: true });
  return leaf;
};
const readDisk = (core: Core, rel: string) => fs.readFileSync(path.join(core.v.root, rel), "utf8");

describe("findUnlinkedMentions edge cases", () => {
  it("skips inline code spans including multi-backtick and single-line triple-backtick code", () => {
    const text = "See `Target` and ``Target `x` `` and ```Target``` then Target.";
    expect(findUnlinkedMentions(text, ["Target"])).toEqual([{ line: 0, start: 55, end: 61 }]);
    expect(text.slice(55, 61)).toBe("Target");
  });

  it("matches fenced code block closing delimiter by character and minimum length", () => {
    const text = [
      "````md",
      "Target",
      "```",
      "Target",
      "~~~",
      "Target",
      "````",
      "Target",
      "~~~",
      "Target",
      "```",
      "Target",
      "~~~~",
      "Target",
    ].join("\n");
    expect(findUnlinkedMentions(text, ["Target"])).toEqual([
      { line: 7, start: 0, end: 6 },
      { line: 13, start: 0, end: 6 },
    ]);
  });

  it("skips single-line and multi-line HTML comments and Obsidian comments, without letting backticked <!-- open one", () => {
    const html = [
      "before <!-- Target --> after Target",
      "open <!-- start",
      "Target",
      "end --> Target",
      "literal `<!--` Target",
    ].join("\n");
    expect(findUnlinkedMentions(html, ["Target"])).toEqual([
      { line: 0, start: 29, end: 35 },
      { line: 3, start: 8, end: 14 },
      { line: 4, start: 15, end: 21 },
    ]);

    const obs = "%% Target 50% note %% and Target";
    expect(findUnlinkedMentions(obs, ["Target"])).toEqual([{ line: 0, start: 26, end: 32 }]);
    expect(obs.slice(26, 32)).toBe("Target");
  });

  it("keeps exact offsets after characters whose lowercase form changes UTF-16 length", () => {
    const text = "İstanbul and Target and Targets";
    const hits = findUnlinkedMentions(text, ["Target"]);
    expect(hits).toEqual([{ line: 0, start: 13, end: 19 }]);
    expect(text.slice(hits[0].start, hits[0].end)).toBe("Target");
  });

  it("respects astral Unicode word boundaries and matches regex metacharacters literally", () => {
    expect(findUnlinkedMentions("𝒜Target and Target", ["Target"])).toEqual([{ line: 0, start: 13, end: 19 }]);
    expect(findUnlinkedMentions("try C++ or C++20", ["C++"])).toEqual([{ line: 0, start: 4, end: 7 }]);
    expect(findUnlinkedMentions("a (note) b", ["(note)"])).toEqual([{ line: 0, start: 2, end: 8 }]);
    expect(findUnlinkedMentions("see a.b and aXb", ["a.b"])).toEqual([{ line: 0, start: 4, end: 7 }]);
  });

  it("deduplicates names differing only in case or whitespace", () => {
    expect(findUnlinkedMentions("Target here", ["Target", "  target  ", ""])).toEqual([{ line: 0, start: 0, end: 6 }]);
  });

  it("dedupeMentions keeps the longest overlapping match on a line", () => {
    const found = findUnlinkedMentions("See Target note and Target.", ["Target", "Target note"]);
    expect(dedupeMentions(found)).toEqual([
      { line: 0, start: 4, end: 15 },
      { line: 0, start: 20, end: 26 },
    ]);
  });
});

describe("Backlinks and Outgoing links unlinked mentions", () => {
  it("Backlinks skips YAML frontmatter, deduplicates overlapping aliases, and links on the shifted line", async () => {
    c = await bootCore({
      "Target note.md": "---\naliases:\n  - Target\n  - target\n---\n# Target note\n",
      "OnlyFm.md": "---\ntitle: Target\naliases:\n  - Target note\n---\nNo mention in body.\n",
      "Source.md": "---\ntitle: Target note\n---\nPlain Target note and `Target` and Target.\n",
    });
    const v = await side<BacklinksView>(c, "backlink");
    await openMd(c, "Target note.md");
    await vi.waitFor(() => expect(v.contentEl.querySelector(".backlink-unlinked > .tree-item-self")).not.toBeNull());
    (v.contentEl.querySelector(".backlink-unlinked > .tree-item-self") as HTMLElement).click();
    await vi.waitFor(() => expect(v.contentEl.querySelectorAll(".backlink-unlinked .search-result")).toHaveLength(1));

    const item = v.contentEl.querySelector(".backlink-unlinked .search-result")!;
    expect(item.querySelector(".search-result-file-title")!.textContent).toContain("Source");
    // Only "Target note" and the final "Target" match: frontmatter, inline code, and overlap are excluded.
    expect(item.querySelector(".search-result-count")!.textContent).toBe("2");
    const row = item.querySelector(".search-result-file-match")!;
    expect(row.getAttribute("data-line")).toBe("3");

    // Clicking Link edits the body line (line 3), leaving frontmatter untouched.
    (row.querySelector("button") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(readDisk(c!, "Source.md")).toBe(
      "---\ntitle: Target note\n---\nPlain [[Target note]] and `Target` and Target.\n",
    ));
  });

  it("Outgoing links skips frontmatter, keeps longest match, and links the mention via linkMention", async () => {
    c = await bootCore({
      "Start.md": "# Start\n",
      "Start here.md": "# Start here\n",
      "Host.md": "---\nsummary: Start here\n---\nBody says Start here.\n",
    });
    const v = await side<OutgoingLinksView>(c, "outgoing-link");
    await openMd(c, "Host.md");
    await vi.waitFor(() => expect(v.contentEl.querySelector(".outgoing-link-section.mod-unlinked > .tree-item-self")).not.toBeNull());
    (v.contentEl.querySelector(".outgoing-link-section.mod-unlinked > .tree-item-self") as HTMLElement).click();
    await vi.waitFor(() => expect(v.contentEl.querySelectorAll(".outgoing-link-item.mod-unlinked")).toHaveLength(1));

    const item = v.contentEl.querySelector(".outgoing-link-item.mod-unlinked")!;
    expect(item.getAttribute("data-path")).toBe("Start here.md");
    const row = item.querySelector(".search-result-file-match")!;
    expect(row.getAttribute("data-line")).toBe("3");

    const source = c.app.vault.getFileByPath("Host.md")!;
    const target = c.app.vault.getFileByPath("Start here.md")!;
    const ok = await linkMention(c.app, source, { line: 3, start: 10, end: 20 }, target, "Start here");
    expect(ok).toBe(true);
    await vi.waitFor(() => expect(readDisk(c!, "Host.md")).toBe(
      "---\nsummary: Start here\n---\nBody says [[Start here]].\n",
    ));
  });
});
