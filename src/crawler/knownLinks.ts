/**
 * Which links can be skipped because the crawl already has the page they lead
 * to (SCAN-258).
 *
 * Two different links to one URL are two different elements, so the per-widget
 * dedupe (SCAN-198) clicks each of them, and each lands on a page the crawler
 * already has. On Kirimaru that was 9,195 clicks and 46% of the crawl's window
 * time. A link whose destination is a page the crawl reached by loading that
 * URL in full can be recorded as a revisit without clicking: replay already
 * trusts that loading such a URL reproduces its state.
 *
 * Resolving the URL is the browser's job, not ours: an `<a>` element's `href`
 * property is the absolute URL the click would follow, resolved against the
 * document's base URL. That covers `<base href>`, relative and `..` paths,
 * protocol-relative URLs, surrounding whitespace and percent-encoding, exactly
 * as the browser would navigate. It is read in the snapshot evaluate that
 * discovery already makes, so it costs no extra round trip.
 *
 * What is never skipped, because the click may do something other than load
 * the URL:
 *
 * - no `href`, or a scheme other than http(s) (`javascript:`, `mailto:`, ...);
 * - any `#` in the URL: a same-page jump, or a page whose content may depend
 *   on the fragment (`/settings#billing`);
 * - a new window or tab (`target` other than `_self`/`_top`/`_parent`,
 *   including one inherited from `<base target>`), or a `download`;
 * - an inline `onclick` attribute, `role` other than `link`, or the markers of
 *   a menu or disclosure widget (`aria-haspopup`, `aria-expanded`,
 *   `aria-controls`, `data-toggle`, `data-bs-toggle`).
 *
 * A click handler added from script cannot be seen from the markup. React sets
 * a no-op `onclick` property on every element with an `onClick` prop, so every
 * Next.js `<Link>` would look handled and nothing could be skipped; the listener
 * scan is no help there either. Such links are judged by URL alone, behind
 * `crawler.skipKnownLinks`.
 */

import { normalizeSeedUrl } from './seedDiscovery';

/** What the snapshot evaluate reads from an `<a href>` in the page. */
export interface AnchorSnapshot {
    /** The element's `href` property: absolute, resolved against the document base. */
    href: string;
    /** Its `target`, or the first `<base target>` when it has none. */
    target: string;
    download: boolean;
    /** It has an `onclick` attribute. */
    inlineOnclick: boolean;
    role: string | null;
    /** It carries a menu or disclosure marker (`aria-haspopup`, `aria-expanded`, ...). */
    widget: boolean;
}

/** Targets that navigate the same window from a top-level page. */
const SAME_WINDOW_TARGETS = new Set(['', '_self', '_top', '_parent']);

/**
 * The key a page is known by: an http(s) URL without a fragment. URLs that
 * carry a fragment are not keys at all (see {@link linkStateKey}).
 * @return The key, or null for anything that is not an http(s) URL.
 */
export function linkUrlKey(url: string): string | null {
    return normalizeSeedUrl(url);
}

/**
 * The key to index a state under, when it was reached by a full load of its
 * URL. A URL with a fragment is not indexed: the page may render something
 * different for each fragment, and links with fragments are never skipped.
 * @param url - The state's URL.
 * @return The key, or null when the state should not be indexed.
 */
export function linkStateKey(url: string): string | null {
    if (url.includes('#')) {
        return null;
    }
    return linkUrlKey(url);
}

/**
 * Where a link leads, when clicking it can only load that URL in this window.
 * @param anchor - The link as read from the page.
 * @return The destination's key, or null when the link must be clicked.
 */
export function skippableLinkDestination(anchor: AnchorSnapshot): string | null {
    // A `#`, even an empty one (`href="#"` resolves to `<page>#`, whose URL
    // `hash` is ''), means a same-document jump or fragment-dependent content.
    if (anchor.href.includes('#')) {
        return null;
    }
    if (!SAME_WINDOW_TARGETS.has(anchor.target.trim().toLowerCase())) {
        return null;
    }
    if (anchor.download || anchor.inlineOnclick || anchor.widget) {
        return null;
    }
    if (anchor.role !== null && anchor.role.trim().toLowerCase() !== 'link') {
        return null;
    }
    return linkUrlKey(anchor.href);
}
