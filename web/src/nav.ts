/**
 * Moving between the app's own views (#/meter, #/agent, ...) must not add browser history entries, so one press of
 * Back from anywhere in the app returns to the page the visitor came from (usually the landing page).
 * Plain `<a href="#/x">` would push an entry per click; these helpers turn such clicks into `location.replace`.
 */
export interface ClickLike { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented: boolean }

/** The in-app route target of a click on a link, or undefined if the browser should handle it (new tab, external, ...). */
export function replaceTarget(href: string | null, target: string | null, ev: ClickLike): string | undefined {
  if (!href || !/^#\/[a-z]*$/.test(href)) return undefined;
  if (target && target !== "_self") return undefined;
  if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return undefined;
  return href;
}

export interface Replaceable { replace(url: string): void }

/** Switches view in place: replaces the current history entry instead of adding one. */
export function goReplace(loc: Replaceable, href: string): void {
  loc.replace(href);
}

/** Installs the click handler on a document: every in-app `#/route` link replaces instead of pushing. */
export function installReplaceNav(doc: Document, loc: Replaceable): () => void {
  const onClick = (e: MouseEvent): void => {
    const a = (e.target as Element | null)?.closest?.("a");
    if (!a) return;
    const href = replaceTarget(a.getAttribute("href"), a.getAttribute("target"), e);
    if (!href) return;
    e.preventDefault();
    goReplace(loc, href);
  };
  doc.addEventListener("click", onClick);
  return () => doc.removeEventListener("click", onClick);
}
