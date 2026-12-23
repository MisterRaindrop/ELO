/** Visible copy and accessibility hints, excluding input values (which may be user content). */
export function productText(container: HTMLElement): string {
  return [container.textContent, ...Array.from(container.querySelectorAll("[aria-label], [title], [placeholder]"), (element) =>
    ["aria-label", "title", "placeholder"].map((name) => element.getAttribute(name) ?? "").join(" "))].join("\n");
}
export const CJK = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
