export const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

export async function getJson<T>(name: string): Promise<T> {
  const res = await fetch(`${import.meta.env.BASE_URL}data/${name}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const short = (s: string, n = 8): string => (s.length > 2 * n + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);
export const link = (href: string, text: string): string =>
  `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;

const ICONS: Record<string, string> = {
  check: '<path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  circle: '<circle cx="8" cy="8" r="4.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-dasharray="2.4 2"/>',
  replay: '<path d="M5 3.2l7 4.8-7 4.8z" fill="currentColor"/>',
  live: '<circle cx="8" cy="8" r="3.4" fill="currentColor"/><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.4"/>',
  x: '<path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
};

/** Small status pill with an icon. `filled` pills are solid, outlined ones are not (never colour alone). */
export const pill = (icon: keyof typeof ICONS, text: string, filled: boolean): string =>
  `<span class="pill ${filled ? "filled" : "outline"}"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">${ICONS[icon] ?? ""}</svg>${esc(text)}</span>`;

/** Contract ID or hash with a working copy button. */
export const copyable = (value: string): string =>
  `<span class="idrow"><code>${esc(value)}</code><button type="button" class="copy" data-copy="${esc(value)}" aria-label="Copy ${esc(value.slice(0, 8))}…">Copy</button></span>`;

export function wireCopy(root: HTMLElement): void {
  root.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button.copy");
    if (!b) return;
    navigator.clipboard.writeText(b.dataset["copy"] ?? "").then(
      () => { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1500); },
      () => { b.textContent = "Select and copy"; },
    );
  });
}
