import { Page } from 'puppeteer';
import { createHash } from 'crypto';
import chalk from 'chalk';
import type { AttemptTiming } from './actionTimings';
import { skippableLinkDestination } from './knownLinks';
import { BatchActionNodeSnapshot, snapshotActionNodes } from './actionSnapshot';
import { performance } from 'perf_hooks';

import CrawlAction from './crawlAction';
import CrawlInput from './crawlInput';
import CrawlState from './crawlState';
import CrawlStateManager from './crawlStateManager';
import DomPath from './domPath';
import DomStripper from './domStripper';
import { findClickableNodes } from './clickableDiscovery';
import { CrawlerSettings } from '../types/crawler';

/**
 * Normalises anything thrown into a message string.
 * @param error - The caught value.
 * @return A human-readable message.
 */
function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

/**
 * One batched `page.evaluate` result per CSS path (failures do not abort siblings).
 */
/**
 * Finds the actions and inputs a crawl state offers.
 *
 * This is everything between "here is a loaded page" and "here are the edges
 * leaving this vertex of the crawl graph": the CDP sweep for event listeners,
 * the batched selector-to-markup round-trips, and the structural hashing that
 * decides whether an action has been seen before.
 *
 * It is separated from `Crawler` because it is where the crawler's per-state
 * cost concentrates, and because `Crawler` had grown to own it alongside browser
 * lifecycle, replay and scope (SCAN-90). Nothing here touches the crawl loop or
 * the shared `CrawlStateManager` beyond the two calls that register an action
 * signature, so it can be reasoned about without the concurrency model.
 */
export class ActionDiscovery {
    /**
     * Max CSS selectors per `page.evaluate` batch (limits payload / eval time per round-trip).
     */
    private static readonly BATCH_ACTION_SELECTOR_CHUNK_SIZE = 100;

    /**
     * @param config - Crawler settings (elements, depth and child limits).
     * @param stripper - Shared DOM stripper, for action hashing.
     * @param debugLog - Sink for gated diagnostics.
     */
    constructor(
        private readonly config: CrawlerSettings,
        private readonly stripper: DomStripper,
        private readonly debugLog: (message: string) => void,
    ) { }

    /**
     * Fetches all possible CrawlInputs on a CrawlState and returns them.
     * @param page - Puppeteer page instance
     * @param currentState - Current crawl state
     * @return Promise resolving to array of CrawlInput objects
     */
    async getCrawlInputs(page: Page, currentState: CrawlState): Promise<CrawlInput[]> {
        const domPath = new DomPath(page);
        const crawlInputs: CrawlInput[] = [];
        let cssPaths: string[];

        // INPUT_FIELDS also feeds the DomStripper interactable set, so it stays
        // type-specific; DISCOVERY_ONLY_INPUT_FIELDS adds bare `<input>` (and any
        // other fill-only selectors) here without touching state identity
        // (SCAN-200 / SCAN-194 RC1).
        for (const input of [...CrawlInput.INPUT_FIELDS, ...CrawlInput.DISCOVERY_ONLY_INPUT_FIELDS]) {
            cssPaths = await domPath.getCssPaths(input.CSS_PATH);
            crawlInputs.push(...cssPaths.map((cssPath) => {
                return new CrawlInput(input.ELEMENT, input.TYPE, cssPath, currentState);
            }));
        }

        return (crawlInputs.length !== 0) ? crawlInputs : [];
    }

    /**
     * Fetches outerHTML / sibling context for many selectors in one or more `page.evaluate` calls.
     * Each path is isolated with try/catch in the page context so one bad selector does not fail the batch.
     */
    private async batchFetchActionNodeSnapshots(page: Page, cssPaths: string[]): Promise<BatchActionNodeSnapshot[]> {
        if (cssPaths.length === 0) {
            return [];
        }

        const all: BatchActionNodeSnapshot[] = [];
        const chunkSize = ActionDiscovery.BATCH_ACTION_SELECTOR_CHUNK_SIZE;

        for (let offset = 0; offset < cssPaths.length; offset += chunkSize) {
            const chunk = cssPaths.slice(offset, offset + chunkSize);
            const batch = await page.evaluate(snapshotActionNodes, chunk);
            all.push(...batch);
        }

        return all;
    }

    /**
     * Fetches all possible CrawlActions on a CrawlState and returns them.
     * @param page - Puppeteer page instance
     * @param currentState - Current crawl state
     * @param crawlManager - Crawl state manager instance
     * @return Promise resolving to array of CrawlAction objects
     */
    async getCrawlActions(
        page: Page,
        currentState: CrawlState,
        crawlManager: CrawlStateManager,
        onDedup?: (element: string, cssPath: string, actionHash: string) => void,
        timing?: AttemptTiming | null,
    ): Promise<CrawlAction[]> {
        const domPath = new DomPath(page);
        const crawlActions: CrawlAction[] = [];
        let cssPaths = new Set<string>();

        // If max crawl depth has been reached then no need to fetch more actions for the given state.
        if (this.config.maxDepth && currentState.getCrawlDepth() >= this.config.maxDepth) {
            return crawlActions;
        }

        const allCssPaths: string[] = [];

        for (const element of this.config.elements) {
            // Check if the selector is for an event (like [click]) or element.
            const partStart = timing ? performance.now() : 0;
            if (/^\[\w+\]$/.test(element)) {
                const event = element.slice(1, -1);
                // Enable the Debugger
                const client = await page.target().createCDPSession();
                try {
                    await client.send('DOM.enable');
                    await client.send('Runtime.enable');
                    // One listener query for the whole page instead of one
                    // per element, and paths computed from the elements
                    // themselves (SCAN-256).
                    const covered = this.config.elements.filter((e) => !/^\[\w+\]$/.test(e));
                    allCssPaths.push(...await findClickableNodes(page, client, event, covered, (stats) =>
                        this.debugLog(
                            `getCrawlActions: [${event}] ${stats.marked} element(s) from ${stats.listenerNodes} listener node(s), ` +
                            `${stats.covered} covered, ${stats.cdpCalls} CDP calls url=${page.url()}`,
                        ),
                    ));
                } catch (error) {
                    // A failed probe loses this state's [click] actions, not
                    // the state: the other selectors still run.
                    this.debugLog(`getCrawlActions: [${event}] probe failed url=${page.url()} error=${errorMessage(error)}`);
                } finally {
                    // One session was created per event selector per state and
                    // never detached, so a long crawl accumulated CDP sessions
                    // against the same target until the browser was closed.
                    await client.detach().catch(() => undefined);
                }
                timing?.add('listenerProbeMs', performance.now() - partStart);
            } else {
                allCssPaths.push(...(await domPath.getCssPaths(element)));
                timing?.add('selectorMs', performance.now() - partStart);
            }
        }

        // Create Set once after collecting all paths
        cssPaths = new Set(allCssPaths);
        const pathList = Array.from(cssPaths);
        const snapshotStart = timing ? performance.now() : 0;
        const snapshots = await this.batchFetchActionNodeSnapshots(page, pathList);
        const stripStart = timing ? performance.now() : 0;
        timing?.add('snapshotMs', stripStart - snapshotStart);

        // Each snapshot is stripped three times — the node, and both of its
        // element siblings — so consecutive actions in a list or table strip the
        // *same* markup repeatedly: action i's next sibling is action i+1's
        // node, and action i+2's previous sibling. Memoizing on the raw HTML
        // collapses those three passes into one for every run of adjacent
        // actions. The cache lives only for this call, so it stays bounded by
        // one state's markup rather than growing with the crawl.
        const stripCache = this.stripper.createCache();

        for (const snap of snapshots) {
            if (!snap.ok) {
                console.error(chalk.red(`[ERROR] batch action snapshot failed for ${snap.cssPath}: ${snap.error}`));
                continue;
            }

            try {
                const node = snap;
                const cssPath = snap.cssPath;

                const nodeStrippedDOM = stripCache.strip(node.outerHTML);
                const prevElementStrippedDOM = node.prevElementOuterHTML
                    ? stripCache.strip(node.prevElementOuterHTML)
                    : '';
                const nextElementStrippedDOM = node.nextElementOuterHTML
                    ? stripCache.strip(node.nextElementOuterHTML)
                    : '';

                const actionHash = createHash('sha256').update(prevElementStrippedDOM + nodeStrippedDOM + nextElementStrippedDOM).digest('hex');
                // Keep it unless the widget has already been clicked somewhere, or
                // the graph is already holding its quota of copies waiting to be
                // clicked. Deferring the real dedup to execution is what stops a
                // single un-executed copy speaking for every page it appears on
                // (SCAN-198).
                if (crawlManager.shouldRetainAction(cssPath, actionHash)) {
                    const crawlAction = new CrawlAction(node.tagName, 'click', cssPath, actionHash, currentState);
                    crawlAction.linkDestination = node.anchor ? skippableLinkDestination(node.anchor) : null;
                    crawlActions.push(crawlAction);
                    crawlManager.registerActionSignature(cssPath, actionHash);
                } else if (onDedup) {
                    // Dropped at discovery: already clicked elsewhere, or enough
                    // copies are already waiting. Reported so the crawl graph can
                    // distinguish a coverage gap caused by dedup from one caused by
                    // pruning.
                    onDedup(node.tagName, cssPath, actionHash);
                }
            } catch (error) {
                console.error(error);
                continue;
            }
        }

        timing?.add('stripMs', performance.now() - stripStart);
        return (crawlActions.length !== 0) ? (this.config.maxChildren ? crawlActions.slice(0, this.config.maxChildren).reverse() : crawlActions.reverse()) : [];
    }

}

export default ActionDiscovery;
