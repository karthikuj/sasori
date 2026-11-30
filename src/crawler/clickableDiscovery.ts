/**
 * `[click]` discovery: elements that act like links or buttons without being
 * `<a>` or `<button>` (SCAN-256).
 *
 * The old probe asked the browser about every element on the page in turn
 * (`DOM.resolveNode` + `DOMDebugger.getEventListeners` each): about 1,000-1,600
 * CDP round trips and 150-570 ms per Kirimaru page, 59 minutes of window time in
 * a full benchmark crawl. Nearly everything it found was an `<a>` or `<button>`
 * the other selectors already cover, and it could not see a control that
 * listens for `mousedown`, because React and other delegating frameworks put
 * every handler but `onClick` on their root.
 *
 * This asks once:
 *
 * 1. `DOMDebugger.getEventListeners` on the document with `depth: -1, pierce:
 *    true` returns every listener on the page, each with its node.
 * 2. It keeps nodes listening for an activation event (`click`, `mousedown`,
 *    `mouseup`, `pointerdown`, `pointerup`), and drops the document and
 *    framework delegation roots, which listen for dozens of event types at once.
 * 3. One `DOM.pushNodesByBackendIdsToFrontend` and one `DOM.querySelectorAll`
 *    for the covered selectors drop what `a`, `button`, ... already find.
 * 4. The few left are marked with an attribute (one `DOM.setAttributeValue`
 *    each; three on a Kirimaru page), and {@link markClickables} runs in the
 *    page to drop plumbing, expand delegated rows and add elements that only
 *    look clickable.
 * 5. `DomPath` computes the marked elements' CSS paths in document order, from
 *    the elements themselves, and the marks are removed.
 *
 * About ten CDP calls per state plus one per uncovered listener element,
 * whatever the page size. The marks are attributes in the live DOM for the few
 * milliseconds between steps 4 and 5; they are always removed, including on
 * error, before anything reads the page's markup.
 */

import type { CDPSession, Page } from 'puppeteer';

import { clearMarks, markClickables, MarkClickablesResult } from './clickableMarker';
import DomPath from './domPath';

/** Events that activate a control. `click` alone misses `mousedown` controls. */
export const ACTIVATION_EVENTS: ReadonlySet<string> = new Set([
    'click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup',
]);

/**
 * A node listening for this many distinct event types is a framework's
 * delegation root, not a control: React registers ~85 on its root container
 * and on every portal container (Next.js's route announcer). A real control
 * listens for a handful.
 */
export const DELEGATION_ROOT_MIN_TYPES = 20;

/** Set via CDP on each listener element, read and removed by the page. */
export const LISTENER_ATTR = 'data-sasori-listener';
/** Set by the page on each element that becomes an action. */
export const CLICKABLE_ATTR = 'data-sasori-clickable';

/** How many `DOM.setAttributeValue` calls may be in flight at once. */
const MARK_CONCURRENCY = 32;

/** One entry of `DOMDebugger.getEventListeners`, the fields used here. */
interface ListenerEntry {
    type: string;
    backendNodeId?: number;
}

/**
 * The nodes worth considering from one page's listeners: those listening for
 * `event` (or any activation event, for `click`), excluding the document and
 * delegation roots. In first-seen order, which is document order.
 * @param listeners - Every listener on the page.
 * @param event - The `[event]` from `crawler.elements`.
 * @param documentBackendId - The document node, never a control.
 * @return Backend node ids.
 */
export function selectListenerNodes(
    listeners: readonly ListenerEntry[],
    event: string,
    documentBackendId: number | undefined,
): number[] {
    const wanted = event === 'click' ? ACTIVATION_EVENTS : new Set([event]);
    const typesByNode = new Map<number, Set<string>>();
    for (const listener of listeners) {
        const id = listener.backendNodeId;
        if (id === undefined) continue;
        let types = typesByNode.get(id);
        if (!types) {
            types = new Set();
            typesByNode.set(id, types);
        }
        types.add(listener.type);
    }
    const out: number[] = [];
    for (const [id, types] of typesByNode) {
        if (id === documentBackendId) continue;
        if (types.size >= DELEGATION_ROOT_MIN_TYPES) continue;
        if ([...types].some((type) => wanted.has(type))) out.push(id);
    }
    return out;
}

/** What one probe did, for the debug log and the tests. */
export interface ClickableProbeStats {
    listenerNodes: number;
    covered: number;
    marked: number;
    cdpCalls: number;
}

/**
 * Finds the elements `[event]` discovery should click, as CSS paths in
 * document order.
 * @param page - The page.
 * @param client - A CDP session on it, with `DOM` and `Runtime` enabled.
 * @param event - The event from `[event]` in `crawler.elements`.
 * @param coveredSelectors - The other `crawler.elements` selectors.
 * @param onStats - Receives what the probe did.
 * @return CSS paths, one per element.
 */
export async function findClickableNodes(
    page: Page,
    client: CDPSession,
    event: string,
    coveredSelectors: readonly string[],
    onStats?: (stats: ClickableProbeStats) => void,
): Promise<string[]> {
    let cdpCalls = 0;
    const send = <T>(method: string, params?: object): Promise<T> => {
        cdpCalls++;
        return (client.send as (m: string, p?: object) => Promise<T>)(method, params);
    };
    const covered = coveredSelectors.join(', ');
    const objectGroup = 'sasori-clickables';

    const { root } = await send<{ root: { nodeId: number; backendNodeId?: number } }>('DOM.getDocument', { depth: 0 });
    let listenerIds: number[] = [];
    try {
        const { object } = await send<{ object: { objectId?: string } }>('DOM.resolveNode', { nodeId: root.nodeId, objectGroup });
        if (object.objectId) {
            const { listeners } = await send<{ listeners: ListenerEntry[] }>('DOMDebugger.getEventListeners', {
                objectId: object.objectId,
                depth: -1,
                pierce: true,
            });
            listenerIds = selectListenerNodes(listeners, event, root.backendNodeId);
        }
    } finally {
        await send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }

    let markedNodeIds: number[] = [];
    let coveredCount = 0;
    if (listenerIds.length > 0) {
        const { nodeIds } = await send<{ nodeIds: number[] }>('DOM.pushNodesByBackendIdsToFrontend', {
            backendNodeIds: listenerIds,
        });
        const coveredIds = new Set<number>();
        if (covered) {
            try {
                const result = await send<{ nodeIds: number[] }>('DOM.querySelectorAll', { nodeId: root.nodeId, selector: covered });
                for (const id of result.nodeIds) coveredIds.add(id);
            } catch {
                // A selector the browser rejects covers nothing.
            }
        }
        // nodeId 0: the node left the document between the two calls.
        markedNodeIds = nodeIds.filter((id) => id !== 0 && !coveredIds.has(id));
        coveredCount = nodeIds.filter((id) => coveredIds.has(id)).length;
    }

    const lookalikes = event === 'click';
    if (markedNodeIds.length === 0 && !lookalikes) {
        onStats?.({ listenerNodes: listenerIds.length, covered: coveredCount, marked: 0, cdpCalls });
        return [];
    }

    let result: MarkClickablesResult = { listenerMarks: 0, marked: 0 };
    let paths: string[] = [];
    try {
        for (let i = 0; i < markedNodeIds.length; i += MARK_CONCURRENCY) {
            await Promise.all(markedNodeIds.slice(i, i + MARK_CONCURRENCY).map((nodeId) =>
                send('DOM.setAttributeValue', { nodeId, name: LISTENER_ATTR, value: '' }).catch(() => undefined),
            ));
        }
        cdpCalls++;
        result = await page.evaluate(markClickables, {
            listenerAttr: LISTENER_ATTR,
            outAttr: CLICKABLE_ATTR,
            covered,
            lookalikes,
        });
        if (result.marked > 0) {
            cdpCalls++;
            paths = await new DomPath(page).getCssPaths(`[${CLICKABLE_ATTR}]`);
        }
    } finally {
        // Always, so no mark is ever left for the action snapshots (which hash
        // markup) or for the app to see. Marks the page could not reach (inside
        // a shadow root) are removed through CDP.
        cdpCalls++;
        await page.evaluate(clearMarks, [LISTENER_ATTR, CLICKABLE_ATTR]).catch(() => undefined);
        if (result.listenerMarks < markedNodeIds.length) {
            await Promise.all(markedNodeIds.map((nodeId) =>
                send('DOM.removeAttribute', { nodeId, name: LISTENER_ATTR }).catch(() => undefined),
            ));
        }
    }
    onStats?.({ listenerNodes: listenerIds.length, covered: coveredCount, marked: result.marked, cdpCalls });
    return paths;
}
