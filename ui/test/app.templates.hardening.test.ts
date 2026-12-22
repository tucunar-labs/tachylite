// Edge-case hardening tests for Templates, Daily notes, and Unique note creator.
import fs from "node:fs";
import path from "node:path";
import moment from "moment";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setBackend } from "../src/ipc";
import { makeVault, type FakeVault } from "./helpers/backend";
import { startSession, type Session } from "../src/app/session";
import { expandTemplate, insertTemplateFile, openTemplatePicker, templateFiles } from "../src/app/core/templates";
import { dailyNotePath, getDailyNote } from "../src/app/core/dailyNotes";
import { createUniqueNote, uniqueNoteName } from "../src/app/core/uniqueNote";
import type { App } from "../src/obsidian/app";

let v: FakeVault;
let session: Session | null = null;
const q = <T extends HTMLElement = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s);
const qa = (s: string, r: ParentNode = document) => [...r.querySelectorAll<HTMLElement>(s)];
const read = (rel: string) => fs.readFileSync(path.join(v.root, rel), "utf8");
const notices = () => qa(".notice").map((n) => n.textContent ?? "");

function setupBackend(): void {
  setBackend(async (cmd, a) => {
    switch (cmd) {
      case "meta_backlinks": case "meta_tags": return {};
      case "vault_search": return [];
      case "launch_args": return { vault: null, script: null };
      case "log_frontend": return null;
      default: return v.backend(cmd, a);
    }
  });
}

async function boot(): Promise<App> {
  const host = document.body.appendChild(document.createElement("div"));
  host.id = "app";
  session = await startSession((await v.backend("vault_info")) as any, host);
  return session.app;
}

async function openNote(app: App, name: string) {
  await app.workspace.openLinkText(name, "", false);
  const view = app.workspace.activeLeaf!.view as any;
  await vi.waitFor(() => expect(view.file?.basename).toBe(name));
  view.editor.focus = () => {};
  return { view, editor: view.editor, cm: view.editor.cm };
}

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  v = makeVault({
    "Note.md": "---\ntags:\n  - a\nflag: false\n---\nbody line\n",
    "Meeting {{date}}.md": "hello\n",
    "BadFm.md": "---\n: [unclosed\n---\nbody\n",
    "Templates/WithProps.md": "---\ntags:\n  - tpl\nstatus: draft\nflag: null\n---\n## {{title}}\n",
    "Templates/Snippet.md": "{{date:YYYY-MM-DD}}",
    "Templates/BadYaml.md": "---\n- not-a-map\n---\nbody\n",
    "Templates/Daily.md": "# {{title}}\ndate={{date}}\ntime={{time}}\n",
    "Templates/Zettel.md": "# {{title}}\ncreated={{date}}\n",
    "Café/Témp.md": "accented\n",
  });
  setupBackend();
});

afterEach(async () => {
  await session?.stop();
  session = null;
  v.cleanup();
  document.body.innerHTML = "";
});

describe("templates hardening", () => {
  it("handles unset, root, missing, empty, trailing-slash, and Unicode template folders", async () => {
    const app = await boot();
    const opts = app.internalPlugins.getPluginById("templates")!.instance.options;

    opts.folder = "";
    expect(templateFiles(app, false)).toBeNull();
    opts.folder = "/";
    expect(templateFiles(app)).toBeNull();
    expect(notices().some((m) => /vault root/i.test(m))).toBe(true);

    opts.folder = "DoesNotExist";
    expect(templateFiles(app)).toBeNull();
    expect(notices().some((m) => /not found/i.test(m))).toBe(true);

    await app.vault.createFolder("EmptyTpls");
    opts.folder = "EmptyTpls";
    expect(templateFiles(app)).toEqual([]);

    opts.folder = "Templates/";
    expect(templateFiles(app)?.map((f) => f.path)).toEqual([
      "Templates/BadYaml.md",
      "Templates/Daily.md",
      "Templates/Snippet.md",
      "Templates/WithProps.md",
      "Templates/Zettel.md",
    ]);

    opts.folder = "Cafe\u0301"; // NFD matching NFC folder "Café"
    expect(templateFiles(app)?.map((f) => f.path)).toEqual(["Café/Témp.md"]);
  });

  it("does not re-expand {{date}} contained in the note title", async () => {
    const app = await boot();
    const at = moment("2024-03-05 14:07", "YYYY-MM-DD HH:mm");
    expect(expandTemplate(app, "# {{title}} ({{date}})", "Meeting {{date}}", at)).toBe("# Meeting {{date}} (2024-03-05)");
  });

  it("merges properties and places body after frontmatter when cursor is inside valid frontmatter", async () => {
    const app = await boot();
    const { editor, view } = await openNote(app, "Note");
    const tpl = app.vault.getFileByPath("Templates/WithProps.md")!;
    editor.setCursor({ line: 1, ch: 0 });
    await insertTemplateFile(app, tpl, editor, view.file);
    expect(editor.getValue()).toBe("---\ntags:\n  - a\n  - tpl\nflag: false\nstatus: draft\n---\n## Note\nbody line\n");
    expect(notices()).toEqual([]);
  });

  it("still inserts a property-less snippet inside frontmatter", async () => {
    const app = await boot();
    const opts = app.internalPlugins.getPluginById("templates")!.instance.options;
    opts.dateFormat = "YYYY-MM-DD";
    const { editor, view } = await openNote(app, "Note");
    const snippet = app.vault.getFileByPath("Templates/Snippet.md")!;
    editor.setCursor({ line: 1, ch: 4 }); // right after "tags"
    await insertTemplateFile(app, snippet, editor, view.file);
    expect(editor.getLine(1)).toBe(`tags${moment().format("YYYY-MM-DD")}:`);
  });

  it("reports invalid template YAML without modifying the note", async () => {
    const app = await boot();
    const { editor, view } = await openNote(app, "Note");
    const before = editor.getValue();
    editor.setCursor({ line: editor.lastLine(), ch: 0 });
    await insertTemplateFile(app, app.vault.getFileByPath("Templates/BadYaml.md")!, editor, view.file);
    expect(editor.getValue()).toBe(before);
    expect(notices().some((m) => /template's properties are not valid YAML/i.test(m))).toBe(true);
  });

  it("places cursor at end of multi-line date/time format and falls back on bad formats", async () => {
    const app = await boot();
    const opts = app.internalPlugins.getPluginById("templates")!.instance.options;
    const { editor } = await openNote(app, "Note");
    const last = editor.lastLine();
    editor.setCursor({ line: last, ch: 0 });

    opts.dateFormat = "YYYY[\n]MM-DD";
    app.commands.executeCommandById("insert-current-date");
    const cur = editor.getCursor();
    expect(cur).toEqual({ line: last + 1, ch: 5 });

    // Corrupted non-string and whitespace-only formats fall back instead of throwing
    opts.dateFormat = 123 as any;
    opts.timeFormat = "   ";
    editor.setCursor({ line: editor.lastLine(), ch: 0 });
    app.commands.executeCommandById("insert-current-date");
    expect(editor.getLine(editor.lastLine())).toMatch(new RegExp(`^${moment().format("YYYY-MM-DD")}`));
    app.commands.executeCommandById("insert-current-time");
    expect(editor.getLine(editor.lastLine())).toMatch(/^\d{4}-\d{2}-\d{2}\d{2}:\d{2}/);
  });

  it("surfaces a notice if reading a picked template fails", async () => {
    const app = await boot();
    const opts = app.internalPlugins.getPluginById("templates")!.instance.options;
    opts.folder = "Templates";
    await openNote(app, "Note");
    vi.spyOn(app.vault, "cachedRead").mockRejectedValueOnce(new Error("gone"));
    openTemplatePicker(app);
    const modal = await vi.waitFor(() => { const m = q(".modal.mod-template-picker"); if (!m) throw new Error("no picker"); return m; });
    const input = q<HTMLInputElement>(".prompt-input", modal)!;
    input.value = "Snippet";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(notices().some((m) => /Failed to insert template:.*gone/.test(m))).toBe(true));
  });
});

describe("daily notes hardening", () => {
  it("expands {{date}} and {{time}} using the target daily note date, not today", async () => {
    const app = await boot();
    const opts = app.internalPlugins.getPluginById("daily-notes")!.instance.options;
    opts.template = "Templates/Daily";
    const target = moment("2021-07-04 08:15", "YYYY-MM-DD HH:mm");
    const f = await getDailyNote(app, target);
    expect(f?.path).toBe("2021-07-04.md");
    expect(read("2021-07-04.md")).toBe("# 2021-07-04\ndate=2021-07-04\ntime=08:15\n");
  });

  it("rejects invalid dates and unsafe/empty daily note format paths with an accurate notice", async () => {
    const app = await boot();
    const opts = app.internalPlugins.getPluginById("daily-notes")!.instance.options;
    expect(dailyNotePath(app, moment.invalid())).toBeNull();

    opts.format = "YYYY:MM/YYYY-MM-DD";
    expect(dailyNotePath(app, moment("2024-03-05"))).toBeNull();
    expect(await getDailyNote(app, moment("2024-03-05"))).toBeNull();
    expect(notices().some((m) => /Invalid daily note date format/i.test(m))).toBe(true);

    opts.format = "../YYYY-MM-DD";
    expect(dailyNotePath(app, moment("2024-03-05"))).toBeNull();

    opts.format = "YYYY/MM/";
    expect(dailyNotePath(app, moment("2024-03-05"))).toBeNull();
  });
});

describe("unique note hardening", () => {
  it("falls back to default format on non-string config and does not re-expand {{date}} in title", async () => {
    const app = await boot();
    const plugin = app.internalPlugins.getPluginById("zk-prefixer")!;
    await plugin.enable();
    const when = moment("2025-03-04 09:05", "YYYY-MM-DD HH:mm");

    plugin.instance.options.format = 999 as any;
    expect(uniqueNoteName(app, when)).toBe("202503040905");

    plugin.instance.options.format = "[{{date}}] YYYYMMDD";
    plugin.instance.options.template = "Templates/Zettel";
    const f = await createUniqueNote(app, when);
    expect(f?.path).toBe("{{date}} 20250304.md");
    expect(read(f!.path)).toBe("# {{date}} 20250304\ncreated=2025-03-04\n");
  });
});
