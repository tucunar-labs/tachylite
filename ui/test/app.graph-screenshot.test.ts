// Graph view "Copy screenshot" menu entry and clipboard image export.
// Verified in happy-dom with a stubbed canvas 2D context, toBlob and ClipboardItem/navigator.clipboard.write.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setBackend } from "../src/ipc";
import { makeVault, type FakeVault } from "./helpers/backend";
import { startSession, type Session } from "../src/app/session";
import { Menu } from "../src/obsidian";
import type { BaseGraphView } from "../src/app/core/graph";

let v: FakeVault;
let session: Session | null = null;
const origCreateElement = document.createElement.bind(document);
const origClipboardItem = (globalThis as any).ClipboardItem;
const origClipboard = navigator.clipboard;

beforeEach(() => {
  document.body.innerHTML = ""; localStorage.clear();
  v = makeVault({ "A.md": "[[B]]\n", "B.md": "b\n" });
  setBackend(async (cmd, a) => {
    switch (cmd) {
      case "meta_backlinks": case "meta_tags": return {};
      case "vault_search": return [];
      case "launch_args": return { vault: null, script: null };
      case "log_frontend": return null;
      default: return v.backend(cmd, a);
    }
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (origClipboardItem === undefined) delete (globalThis as any).ClipboardItem;
  else (globalThis as any).ClipboardItem = origClipboardItem;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
  await session?.stop();
  session = null;
  v.cleanup();
  document.body.innerHTML = "";
});

async function boot() {
  session = await startSession((await v.backend("vault_info")) as any, document.body.appendChild(document.createElement("div")));
  return session.app;
}

async function openGraph(app: any): Promise<BaseGraphView> {
  expect(app.commands.executeCommandById("graph:open")).toBe(true);
  await vi.waitFor(() => expect(app.workspace.getLeavesOfType("graph")[0]?.view.canvas).toBeTruthy());
  return app.workspace.getLeavesOfType("graph")[0].view as BaseGraphView;
}

async function openLocalGraph(app: any): Promise<BaseGraphView> {
  await app.workspace.openLinkText("A", "", "tab");
  expect(app.commands.executeCommandById("graph:open-local")).toBe(true);
  await vi.waitFor(() => expect(app.workspace.getLeavesOfType("localgraph")[0]?.view.canvas).toBeTruthy());
  return app.workspace.getLeavesOfType("localgraph")[0].view as BaseGraphView;
}

function menuTitles(view: BaseGraphView, source: string): string[] {
  const m = new Menu();
  view.onPaneMenu(m, source);
  return (m as any).items.map((i: any) => i.titleEl?.textContent ?? i.title);
}

function stubCanvasExport(blob: Blob | null, bg = "rgb(30, 30, 46)") {
  const fillRect = vi.fn();
  const drawImage = vi.fn();
  let fillStyle = "";
  const ctx = {
    get fillStyle() { return fillStyle; },
    set fillStyle(val: string) { fillStyle = val; },
    fillRect,
    drawImage,
  };
  const created: HTMLCanvasElement[] = [];
  vi.spyOn(document, "createElement").mockImplementation(((tag: string, options?: any) => {
    const el = origCreateElement(tag, options);
    if (tag.toLowerCase() === "canvas") {
      created.push(el as HTMLCanvasElement);
      (el as HTMLCanvasElement).getContext = vi.fn(() => ctx as any);
      (el as HTMLCanvasElement).toBlob = vi.fn((cb: BlobCallback, type?: string) => {
        expect(type).toBe("image/png");
        cb(blob);
      });
    }
    return el;
  }) as typeof document.createElement);
  const realGetComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
    if (el.classList.contains("graph-view-container")) {
      return { backgroundColor: bg, getPropertyValue: () => "" } as unknown as CSSStyleDeclaration;
    }
    return realGetComputedStyle(el);
  });
  return { fillRect, drawImage, getFillStyle: () => fillStyle, created };
}

function stubClipboard() {
  const write = vi.fn(async (items: any[]) => {
    for (const item of items) {
      for (const v of Object.values(item.items)) await v;
    }
  });
  class FakeClipboardItem {
    constructor(public items: Record<string, Blob | Promise<Blob>>) {}
  }
  (globalThis as any).ClipboardItem = FakeClipboardItem;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
  return { write, FakeClipboardItem };
}

describe("graph view Copy screenshot", () => {
  it("shows Copy screenshot next to Bookmark... on the global graph menu", async () => {
    const app = await boot();
    const g = await openGraph(app);
    for (const source of ["tab-header", "more-options"]) {
      const m = new Menu();
      g.onPaneMenu(m, source);
      const items = (m as any).items;
      const titles = items.map((i: any) => i.titleEl?.textContent ?? i.title);
      expect(titles).toEqual(["Copy screenshot", "Bookmark..."]);
      expect(items[0].section).toBe("action");
      expect(items[1].section).toBe("action");
      expect(items[0].iconEl.getAttribute("data-icon")).toBe("lucide-camera");
    }
  });

  it("shows Copy screenshot on the local graph menu and when bookmarks are disabled", async () => {
    const app = await boot();
    const lg = await openLocalGraph(app);
    expect(menuTitles(lg, "tab-header")).toEqual(["Copy screenshot"]);
    await app.internalPlugins.plugins["bookmarks"].disable();
    const g = await openGraph(app);
    expect(menuTitles(g, "tab-header")).toEqual(["Copy screenshot"]);
  });

  it("composites the graph onto the container background, writes a PNG ClipboardItem and shows a Notice", async () => {
    const app = await boot();
    const g = await openGraph(app);
    g.canvas.width = 640;
    g.canvas.height = 480;
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
    const cv = stubCanvasExport(png, "rgb(20, 24, 32)");
    const { write, FakeClipboardItem } = stubClipboard();

    const ok = await g.copyScreenshot();
    expect(ok).toBe(true);
    expect(cv.created).toHaveLength(1);
    expect(cv.created[0].width).toBe(640);
    expect(cv.created[0].height).toBe(480);
    expect(cv.getFillStyle()).toBe("rgb(20, 24, 32)");
    expect(cv.fillRect).toHaveBeenCalledWith(0, 0, 640, 480);
    expect(cv.drawImage).toHaveBeenCalledWith(g.canvas, 0, 0);
    expect(write).toHaveBeenCalledTimes(1);
    const items = write.mock.calls[0][0];
    expect(items).toHaveLength(1);
    expect(items[0]).toBeInstanceOf(FakeClipboardItem);
    expect(await items[0].items["image/png"]).toBe(png);
    expect(document.querySelector(".notice")?.textContent).toBe("Screenshot copied to clipboard");
  });

  it("invokes copyScreenshot when the Copy screenshot menu item is clicked", async () => {
    const app = await boot();
    const g = await openGraph(app);
    const spy = vi.spyOn(g, "copyScreenshot").mockResolvedValue(true);
    const m = new Menu();
    g.onPaneMenu(m, "more-options");
    (m as any).items[0].callback();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("reports failure with a Notice when clipboard image write is unavailable", async () => {
    const app = await boot();
    const g = await openGraph(app);
    stubCanvasExport(new Blob(["png"], { type: "image/png" }));
    delete (globalThis as any).ClipboardItem;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const ok = await g.copyScreenshot();
    expect(ok).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(document.querySelector(".notice")?.textContent).toBe("Unable to copy screenshot to clipboard");
  });

  it("reports failure with a Notice when PNG encoding returns null", async () => {
    const app = await boot();
    const g = await openGraph(app);
    stubCanvasExport(null);
    const { write } = stubClipboard();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const ok = await g.copyScreenshot();
    expect(ok).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(document.querySelector(".notice")?.textContent).toBe("Unable to copy screenshot to clipboard");
  });
});
