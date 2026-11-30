/* istanbul ignore file -- runs inside the page; coverage counters would break it there. */
/**
 * The in-page half of `[click]` discovery (SCAN-256).
 *
 * {@link markClickables} runs **inside the page** (`page.evaluate`), so it must
 * be self-contained: no imports, no closures, browser globals only. It lives in
 * its own module so a test can run this exact function in real Chrome.
 *
 * It takes the elements the listener query marked, adds the ones that only
 * *look* clickable, and leaves one attribute on each element that should become
 * a crawl action, so the caller can compute their CSS paths with `DomPath` in
 * document order and then remove the attribute again.
 */

/** Arguments for {@link markClickables}. */
export interface MarkClickablesArgs {
    /** Attribute the caller set (via CDP) on every element with a matching listener. */
    listenerAttr: string;
    /** Attribute to set on every element that should become an action. */
    outAttr: string;
    /** The other `crawler.elements` selectors, joined; '' when there are none. */
    covered: string;
    /** Also add elements that look clickable without a visible listener. */
    lookalikes: boolean;
}

/** What {@link markClickables} did. */
export interface MarkClickablesResult {
    /** Listener-marked elements it found and unmarked, in the document and open shadow roots. */
    listenerMarks: number;
    /** Elements it marked with `outAttr`. */
    marked: number;
}

/**
 * Marks the elements `[click]` discovery should turn into actions. Runs in the page.
 *
 * From the listener-marked elements it drops what is never a control (`html`,
 * `body`, live regions such as Next.js's route announcer) and expands a
 * delegated row into its items: when an element has no box of its own
 * (`display: contents`) or two or more children that look clickable, the
 * children are the controls and clicking the parent's centre exercises none of
 * them.
 *
 * With `lookalikes`, it adds elements that look clickable and are not inside a
 * covered element: an interactive `role`, a `tabindex` of 0 or more, or
 * `cursor: pointer` set on the element itself rather than inherited. React and
 * other frameworks that delegate events register every handler but `onClick` on
 * their root, so a `mousedown`-only control has no listener of its own to find.
 * @param args - See {@link MarkClickablesArgs}.
 * @return Counts, for the caller's consistency checks.
 */
export function markClickables(args: MarkClickablesArgs): MarkClickablesResult {
    // Browser globals through a typed view: the Node build has no DOM lib.
    type El = {
        tagName: string;
        children: ArrayLike<El>;
        parentElement: El | null;
        closest: (selector: string) => El | null;
        getClientRects: () => { length: number };
        getAttribute: (name: string) => string | null;
        setAttribute: (name: string, value: string) => void;
        removeAttribute: (name: string) => void;
        querySelectorAll: (selector: string) => ArrayLike<El>;
        shadowRoot?: { querySelectorAll: (selector: string) => ArrayLike<El> } | null;
    };
    const g = globalThis as unknown as {
        document: { documentElement: El; body: El | null; querySelectorAll: (selector: string) => ArrayLike<El> };
        getComputedStyle: (el: El) => { cursor: string };
    };
    const doc = g.document;
    const getComputedStyle = g.getComputedStyle;
    const ROLES = new Set([
        'button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
        'option', 'checkbox', 'radio', 'switch', 'treeitem',
    ]);
    // Form fields are found as inputs, not actions; a <label> clicks its field.
    const FORM = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP', 'LABEL', 'DATALIST']);
    // Live regions announce changes; they are never something to click.
    const LIVE = new Set(['alert', 'status', 'log', 'marquee', 'timer']);

    const inCovered = (el: El): boolean => {
        if (!args.covered) return false;
        try {
            return el.closest(args.covered) !== null;
        } catch {
            return false;
        }
    };
    const hasBox = (el: El): boolean => el.getClientRects().length > 0;
    const ownPointer = (el: El): boolean => {
        if (getComputedStyle(el).cursor !== 'pointer') return false;
        const parent = el.parentElement;
        return !parent || getComputedStyle(parent).cursor !== 'pointer';
    };
    const looksClickable = (el: El): boolean => {
        if (FORM.has(el.tagName)) return false;
        const role = (el.getAttribute('role') ?? '').trim().toLowerCase();
        if (ROLES.has(role)) return true;
        const tabindex = el.getAttribute('tabindex');
        if (tabindex !== null && tabindex.trim() !== '' && Number(tabindex) >= 0) return true;
        return ownPointer(el);
    };
    const isPlumbing = (el: El): boolean => {
        if (el === doc.documentElement || el === doc.body) return true;
        const role = (el.getAttribute('role') ?? '').trim().toLowerCase();
        if (LIVE.has(role)) return true;
        const live = el.getAttribute('aria-live');
        return live !== null && live.trim().toLowerCase() !== 'off';
    };

    const chosen = new Set<El>();
    const listened = Array.from(doc.querySelectorAll(`[${args.listenerAttr}]`));
    for (const el of listened) {
        el.removeAttribute(args.listenerAttr);
        if (isPlumbing(el)) continue;
        const children = Array.from(el.children).filter((child) => !inCovered(child));
        const clickableChildren = children.filter(looksClickable);
        if (!hasBox(el) && children.length > 0) {
            // No box: nothing to click on the element itself.
            const items = clickableChildren.length > 0 ? clickableChildren : children.filter(hasBox);
            for (const item of items) chosen.add(item);
            continue;
        }
        if (clickableChildren.length >= 2) {
            for (const item of clickableChildren) chosen.add(item);
            continue;
        }
        chosen.add(el);
    }

    // A listener inside an open shadow root has no CSS path from the document,
    // so it cannot be an action; just take its mark off. Only marks inside a
    // closed shadow root are left for the caller to remove through CDP.
    let shadowMarks = 0;
    const roots = Array.from(doc.querySelectorAll('*')).filter((el) => el.shadowRoot);
    while (roots.length > 0) {
        const shadow = roots.pop()!.shadowRoot!;
        for (const el of Array.from(shadow.querySelectorAll(`[${args.listenerAttr}]`))) {
            el.removeAttribute(args.listenerAttr);
            shadowMarks++;
        }
        for (const el of Array.from(shadow.querySelectorAll('*'))) {
            if (el.shadowRoot) roots.push(el);
        }
    }

    if (args.lookalikes && doc.body) {
        for (const el of Array.from(doc.body.querySelectorAll('*'))) {
            if (chosen.has(el) || inCovered(el) || !looksClickable(el) || !hasBox(el)) continue;
            chosen.add(el);
        }
    }

    for (const el of chosen) el.setAttribute(args.outAttr, '');
    return { listenerMarks: listened.length + shadowMarks, marked: chosen.size };
}

/**
 * Removes both attributes from every element in the document. Runs in the page.
 * @param attrs - Attribute names to remove.
 */
export function clearMarks(attrs: string[]): number {
    const doc = (globalThis as unknown as {
        document: { querySelectorAll: (s: string) => ArrayLike<{ removeAttribute: (n: string) => void }> };
    }).document;
    let removed = 0;
    for (const attr of attrs) {
        for (const el of Array.from(doc.querySelectorAll(`[${attr}]`))) {
            el.removeAttribute(attr);
            removed++;
        }
    }
    return removed;
}
