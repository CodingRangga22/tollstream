import { describe, expect, it } from "vitest";
import { goReplace, replaceTarget, type ClickLike } from "../web/src/nav.js";

const plain: ClickLike = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };

/** A browser history model: `assign` pushes an entry (what a plain hash link does), `replace` rewrites the current one. */
class FakeHistory {
  stack = ["/"];
  index = 0;
  get url(): string { return this.stack[this.index]!; }
  push(u: string): void { this.stack = [...this.stack.slice(0, this.index + 1), u]; this.index += 1; }
  replace(u: string): void { this.stack[this.index] = u; }
  back(): void { this.index = Math.max(0, this.index - 1); }
  forward(): void { this.index = Math.min(this.stack.length - 1, this.index + 1); }
}

/** What the document-level click handler does for a click on `href`. */
function click(h: FakeHistory, href: string): void {
  const t = replaceTarget(href, null, plain);
  if (t) goReplace(h, t);
  else h.push(href);
}

describe("in-app navigation adds no history entries", () => {
  it("switching between all views then pressing Back once returns to the landing page", () => {
    const h = new FakeHistory();
    h.push("/app/#/meter"); // arriving from the landing page's "Try the replay" link: one entry
    for (const r of ["#/guardrails", "#/receipts", "#/meter", "#/agent"]) click(h, r);
    expect(h.stack).toHaveLength(2);
    expect(h.url).toBe("#/agent");
    h.back();
    expect(h.url).toBe("/");
    h.forward();
    expect(h.url).toBe("#/agent"); // Forward lands on the last view that was shown
  });

  it("a deep link needs no click handling and the first view is just the entry that was opened", () => {
    const h = new FakeHistory();
    h.push("/app/#/guardrails");
    click(h, "#/receipts");
    h.back();
    expect(h.url).toBe("/");
  });

  it("leaves everything that is not a plain in-app view link to the browser", () => {
    expect(replaceTarget("#/agent", null, plain)).toBe("#/agent");
    expect(replaceTarget("../", null, plain)).toBeUndefined();
    expect(replaceTarget("https://github.com/x", "_blank", plain)).toBeUndefined();
    expect(replaceTarget("#main", null, plain)).toBeUndefined();
    expect(replaceTarget("#/agent", "_blank", plain)).toBeUndefined();
    expect(replaceTarget("#/agent", null, { ...plain, ctrlKey: true })).toBeUndefined();
    expect(replaceTarget("#/agent", null, { ...plain, button: 1 })).toBeUndefined();
    expect(replaceTarget("#/agent", null, { ...plain, defaultPrevented: true })).toBeUndefined();
    expect(replaceTarget(null, null, plain)).toBeUndefined();
  });
});
