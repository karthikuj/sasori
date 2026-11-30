/* istanbul ignore file -- runs inside the page; coverage counters would break it there. */
/**
 * The in-page half of action discovery: one evaluate reads, for every
 * candidate selector, the markup its action hash is built from and, for an HTML
 * `<a href>`, where clicking it leads (SCAN-258).
 *
 * {@link snapshotActionNodes} runs **inside the page** (`page.evaluate`), so it
 * must be self-contained: no imports, no closures, browser globals only. It
 * lives in its own module so a test can run this exact function in a real
 * browser, which is the only thing that resolves URLs the way a click does.
 */

import type { AnchorSnapshot } from './knownLinks';

/** One selector's result. */
export type BatchActionNodeSnapshot =
    | {
        ok: true;
        cssPath: string;
        outerHTML: string;
        tagName: string;
        prevElementOuterHTML: string | null;
        nextElementOuterHTML: string | null;
        /** Set for an HTML `<a>` with an `href` attribute (SCAN-258). */
        anchor: AnchorSnapshot | null;
    }
    | { ok: false; cssPath: string; error: string };

/**
 * Snapshots the nodes `paths` select. Runs in the page.
 * @param paths - CSS selectors, one per candidate action.
 * @return One result per selector, in order.
 */
export function snapshotActionNodes(paths: string[]): BatchActionNodeSnapshot[] {
    const out: BatchActionNodeSnapshot[] = [];
    type El = {
        outerHTML: string;
        tagName: string;
        namespaceURI: string | null;
        href?: unknown;
        previousElementSibling: { outerHTML: string } | null;
        nextElementSibling: { outerHTML: string } | null;
        hasAttribute: (name: string) => boolean;
        getAttribute: (name: string) => string | null;
    };
    const doc = (globalThis as unknown as { document: { querySelector: (s: string) => unknown } }).document;
    // The first <base target> applies to every link without its own
    // target (HTML's "get an element's target"). Read once per batch.
    const baseEl = doc.querySelector('base[target]') as El | null;
    const baseTarget = baseEl ? (baseEl.getAttribute('target') ?? '') : '';
    const WIDGET_ATTRS = ['aria-haspopup', 'aria-expanded', 'aria-controls', 'data-toggle', 'data-bs-toggle'];
    for (const cssPath of paths) {
        try {
            const el = doc.querySelector(cssPath) as El | null;
            if (!el) {
                out.push({ ok: false, cssPath, error: 'not found' });
                continue;
            }
            // Only an HTML <a> with an href is a link. Its href
            // *property* is the URL a click follows, already
            // resolved by the browser against the document's base
            // URL (<base href>, relative paths, whitespace). An SVG
            // <a> has an SVGAnimatedString there, so it is left out.
            const isLink = el.tagName === 'A' &&
                el.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
                el.hasAttribute('href') &&
                typeof el.href === 'string';
            out.push({
                ok: true,
                cssPath,
                outerHTML: el.outerHTML,
                tagName: el.tagName,
                prevElementOuterHTML: el.previousElementSibling
                    ? el.previousElementSibling.outerHTML
                    : null,
                nextElementOuterHTML: el.nextElementSibling
                    ? el.nextElementSibling.outerHTML
                    : null,
                anchor: isLink
                    ? {
                        href: el.href as string,
                        target: el.hasAttribute('target') ? (el.getAttribute('target') ?? '') : baseTarget,
                        download: el.hasAttribute('download'),
                        inlineOnclick: el.hasAttribute('onclick'),
                        role: el.getAttribute('role'),
                        widget: WIDGET_ATTRS.some((name) => el.hasAttribute(name)),
                    }
                    : null,
            });
        } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            out.push({ ok: false, cssPath, error: msg });
        }
    }
    return out;
}
