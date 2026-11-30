/**
 * Skipping a plain link to a page the crawl already has (SCAN-258).
 *
 * The URL itself is resolved by the browser; `tests/browser/anchorSnapshot.chrome.test.ts`
 * checks that against real Chrome, `<base>` included. These tests cover
 * everything after: which links may be skipped, which pages count as known,
 * the crawl's decision, and what the crawl graph and timing profile record.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import ActionDiscovery from '../../src/crawler/actionDiscovery';
import { ActionTimings } from '../../src/crawler/actionTimings';
import CrawlAction from '../../src/crawler/crawlAction';
import { CrawlGraphRecorder } from '../../src/crawler/crawlGraphRecorder';
import CrawlInput from '../../src/crawler/crawlInput';
import CrawlState from '../../src/crawler/crawlState';
import CrawlStateManager from '../../src/crawler/crawlStateManager';
import Crawler from '../../src/crawler/crawler';
import DomStripper from '../../src/crawler/domStripper';
import { AnchorSnapshot, linkStateKey, linkUrlKey, skippableLinkDestination } from '../../src/crawler/knownLinks';
import { ConfigValidator } from '../../src/models/configModel';
import type { CrawlerConfig } from '../../src/types/crawler';

const anchor = (over: Partial<AnchorSnapshot> = {}): AnchorSnapshot => ({
    href: 'https://shop.test/p/1',
    target: '',
    download: false,
    inlineOnclick: false,
    role: null,
    widget: false,
    ...over,
});

describe('skippableLinkDestination', () => {
    it('returns the URL of a plain same-window http(s) link', () => {
        expect(skippableLinkDestination(anchor())).toBe('https://shop.test/p/1');
        expect(skippableLinkDestination(anchor({ href: 'http://shop.test/a?b=1' }))).toBe('http://shop.test/a?b=1');
    });

    it('normalises the URL the way the state index does', () => {
        expect(skippableLinkDestination(anchor({ href: 'HTTPS://Shop.TEST:443/a/./b/../c' }))).toBe('https://shop.test/a/c');
    });

    it.each([
        ['any #, even an empty one', { href: 'https://shop.test/p#' }],
        ['a fragment', { href: 'https://shop.test/p#reviews' }],
        ['javascript:', { href: 'javascript:void(0)' }],
        ['mailto:', { href: 'mailto:a@shop.test' }],
        ['ftp:', { href: 'ftp://shop.test/f' }],
        ['an unparseable URL', { href: 'http://' }],
        ['target _blank', { target: '_blank' }],
        ['a named target', { target: 'preview' }],
        ['a download', { download: true }],
        ['an inline onclick', { inlineOnclick: true }],
        ['role="button"', { role: 'button' }],
        ['role="menuitem"', { role: 'menuitem' }],
        ['an empty role', { role: '' }],
        ['a menu or disclosure marker', { widget: true }],
    ])('is null for %s', (_label, over) => {
        expect(skippableLinkDestination(anchor(over as Partial<AnchorSnapshot>))).toBeNull();
    });

    it.each(['', '_self', '_SELF', ' _top ', '_parent'])('allows the same-window target %p', (target) => {
        expect(skippableLinkDestination(anchor({ target }))).toBe('https://shop.test/p/1');
    });

    it('allows role="link"', () => {
        expect(skippableLinkDestination(anchor({ role: 'Link' }))).toBe('https://shop.test/p/1');
    });
});

describe('page keys', () => {
    it('strips nothing but normalises scheme, host, port and dot segments', () => {
        expect(linkUrlKey('HTTP://A.test:80/x/../y?q=1')).toBe('http://a.test/y?q=1');
    });

    it('does not index a state whose URL has a fragment', () => {
        expect(linkStateKey('https://shop.test/settings#billing')).toBeNull();
        expect(linkStateKey('https://shop.test/settings#')).toBeNull();
        expect(linkStateKey('https://shop.test/settings')).toBe('https://shop.test/settings');
    });

    it('keeps the query, its order, and an empty one, distinct', () => {
        expect(linkUrlKey('https://shop.test/a?x=1&y=2')).not.toBe(linkUrlKey('https://shop.test/a?y=2&x=1'));
        expect(linkUrlKey('https://shop.test/a?')).not.toBe(linkUrlKey('https://shop.test/a'));
    });
});

describe('CrawlStateManager known pages', () => {
    const state = (url: string, hash: string, arrival: 'link' | 'dom'): CrawlState => new CrawlState(url, hash, 1, arrival);

    it('knows a page reached by a full load of its URL, not one reached by a click', () => {
        const m = new CrawlStateManager();
        const link = state('https://shop.test/a', 'a', 'link');
        m.registerState(link);
        m.registerState(state('https://shop.test/b', 'b', 'dom'));

        expect(m.getLinkState('https://shop.test/a')).toBe(link);
        expect(m.getLinkState('https://shop.test/b')).toBeNull();
    });

    it('looks a destination up by its normalised URL', () => {
        const m = new CrawlStateManager();
        const link = state('https://shop.test/a', 'a', 'link');
        m.registerState(link);
        expect(m.getLinkState('HTTPS://SHOP.test:443/a')).toBe(link);
        expect(m.getLinkState('not a url')).toBeNull();
    });

    it('does not index a page reached at a URL with a fragment', () => {
        const m = new CrawlStateManager();
        m.registerState(state('https://shop.test/s#tab', 's', 'link'));
        expect(m.getLinkState('https://shop.test/s')).toBeNull();
    });

    it('keeps the first state reached for a URL', () => {
        const m = new CrawlStateManager();
        const first = state('https://shop.test/a', 'a1', 'link');
        m.registerState(first);
        m.registerState(state('https://shop.test/a', 'a2', 'link'));
        expect(m.getLinkState('https://shop.test/a')).toBe(first);
    });

    it('takes an extra URL for a state, as for a seed that redirected', () => {
        const m = new CrawlStateManager();
        const login = state('https://shop.test/login', 'login', 'link');
        m.registerState(login);
        m.registerLinkUrl('https://shop.test/account', login);
        expect(m.getLinkState('https://shop.test/account')).toBe(login);
    });

    it('forgets every page, for a re-login, and learns again afterwards', () => {
        const m = new CrawlStateManager();
        m.registerState(state('https://shop.test/a', 'a', 'link'));
        m.forgetLinkStates();
        expect(m.getLinkState('https://shop.test/a')).toBeNull();

        const again = state('https://shop.test/a', 'a2', 'link');
        m.registerState(again);
        expect(m.getLinkState('https://shop.test/a')).toBe(again);
    });
});

describe('ActionDiscovery records where a link leads', () => {
    it('sets linkDestination from the anchor snapshot, and only for skippable links', async () => {
        const config = (global as any).testUtils.createValidConfig() as CrawlerConfig;
        config.crawler.elements = ['a'];
        config.crawler.maxChildren = 0;
        const discovery = new ActionDiscovery(
            config.crawler,
            new DomStripper([...config.crawler.elements, ...CrawlInput.INPUT_FIELDS.map((f) => f.CSS_PATH)]),
            () => undefined,
        );
        const snaps: Record<string, AnchorSnapshot | null> = {
            'A#plain': anchor({ href: 'https://shop.test/p/1' }),
            'A#blank': anchor({ href: 'https://shop.test/p/2', target: '_blank' }),
            'A#nohref': null,
        };
        const page = {
            url: (): string => 'https://shop.test/',
            $$eval: jest.fn(async () => Object.keys(snaps)),
            evaluate: jest.fn(async (_fn: unknown, paths: string[]) => paths.map((cssPath) => ({
                ok: true,
                cssPath,
                outerHTML: `<a id="${cssPath}">x</a>`,
                tagName: 'A',
                prevElementOuterHTML: null,
                nextElementOuterHTML: null,
                anchor: snaps[cssPath] ?? null,
            }))),
        };
        const state = new CrawlState('https://shop.test/', 'root', 0, 'link');

        const actions = await discovery.getCrawlActions(page as any, state, new CrawlStateManager());
        const byPath = Object.fromEntries(actions.map((a) => [a.cssPath, a.linkDestination]));

        expect(byPath).toEqual({
            'A#plain': 'https://shop.test/p/1',
            'A#blank': null,
            'A#nohref': null,
        });
    });
});

describe('CrawlGraphRecorder', () => {
    it('records a skipped link as revisited, skipped, pointing at the known page', () => {
        const rec = new CrawlGraphRecorder();
        const from = new CrawlState('https://shop.test/', 'root', 0, 'link');
        const known = new CrawlState('https://shop.test/p/1', 'p1', 1, 'link');
        rec.recordState(from);
        rec.recordState(known);
        const skipped = new CrawlAction('A', 'click', 'A#p1', 'h1', from);
        const clicked = new CrawlAction('A', 'click', 'A#p2', 'h2', from);
        rec.recordDiscovered(skipped);
        rec.recordDiscovered(clicked);

        rec.recordPruned(skipped, 'known-link', known);
        rec.recordPruned(clicked, 'revisited');
        const edges = rec.snapshot('https://shop.test/').edges;

        expect(edges.find((e) => e.cssPath === 'A#p1')).toMatchObject({
            status: 'revisited', skipped: true, to: known.stateId, toStateHash: 'p1',
        });
        // A real revisit is unchanged: no target, no `skipped` key at all.
        const real = edges.find((e) => e.cssPath === 'A#p2')!;
        expect(real).toMatchObject({ status: 'revisited', to: null });
        expect(real).not.toHaveProperty('skipped');
    });
});

describe('Crawler: skipping a link to a known page', () => {
    let tmp: string;
    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sasori-skip-'));
    });
    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    function setup(over: { skipKnownLinks?: boolean; destination?: string | null; knownArrival?: 'link' | 'dom'; include?: string[] } = {}) {
        const config = (global as any).testUtils.createValidConfig() as CrawlerConfig;
        config.crawler.includeRegexes = over.include ?? ['https://shop\\.test(?:/.*|)'];
        if (over.skipKnownLinks !== undefined) config.crawler.skipKnownLinks = over.skipKnownLinks;
        config.crawler.recordCrawlGraph = true;
        const crawler = new Crawler(config) as any;
        crawler.graphRecorder = new CrawlGraphRecorder();
        crawler.timings = new ActionTimings(path.join(tmp, 't.jsonl'));

        const manager = new CrawlStateManager();
        const here = new CrawlState('https://shop.test/', 'root', 0, 'link');
        const known = new CrawlState('https://shop.test/p/1', 'p1', 1, over.knownArrival ?? 'link');
        manager.registerState(here);
        manager.registerState(known);
        crawler.graphRecorder.recordState(here);
        crawler.graphRecorder.recordState(known);

        const action = new CrawlAction('A', 'click', 'A#p1', 'h', here);
        action.linkDestination = over.destination === undefined ? 'https://shop.test/p/1' : over.destination;
        here.crawlActions = [action];
        crawler.graphRecorder.recordDiscovered(action);

        crawler.performAction = jest.fn().mockResolvedValue(true);
        crawler.getPageHash = jest.fn().mockResolvedValue('p1');
        return { crawler, manager, here, known, action };
    }

    const run = async (s: ReturnType<typeof setup>): Promise<CrawlState> =>
        s.crawler.crawlOneAction(s.manager, s.action, { url: () => 'https://shop.test/' }, s.here);

    it('records the revisit without clicking, and the window stays where it is', async () => {
        const s = setup();
        const after = await run(s);

        expect(s.crawler.performAction).not.toHaveBeenCalled();
        expect(after).toBe(s.here);
        expect(s.here.crawlActions).toEqual([]);
        const edge = s.crawler.graphRecorder.snapshot('https://shop.test/').edges.find((e: any) => e.cssPath === 'A#p1');
        expect(edge).toMatchObject({ status: 'revisited', skipped: true, to: s.known.stateId });
        const summary = await s.crawler.timings.close();
        expect(summary.skippedKnownLinks).toBe(1);
        expect(summary.attempts).toBe(0);
    });

    it('does not spend the widget\'s signature, so its other copies are judged on their own URL', async () => {
        const s = setup();
        await run(s);
        expect(s.manager.hasExecutedActionSignature('A#p1', 'h')).toBe(false);
    });

    it.each([
        ['the switch is off', { skipKnownLinks: false }],
        ['the link has no skippable destination', { destination: null }],
        ['the page was only reached by a click', { knownArrival: 'dom' as const }],
        ['the page is not known', { destination: 'https://shop.test/p/2' }],
        ['the destination is out of scope', { include: ['https://shop\\.test/(?!p/).*'] }],
    ])('clicks when %s', async (_label, over) => {
        const s = setup(over);
        await run(s);
        expect(s.crawler.performAction).toHaveBeenCalledTimes(1);
        const edge = s.crawler.graphRecorder.snapshot('https://shop.test/').edges.find((e: any) => e.cssPath === 'A#p1');
        expect(edge).not.toHaveProperty('skipped');
    });

    it('is on by default, and the switch is a config key in both schemas', () => {
        const config = (global as any).testUtils.createValidConfig();
        expect(config.crawler.skipKnownLinks).toBeUndefined();
        expect(ConfigValidator.validate({ ...config, crawler: { ...config.crawler, skipKnownLinks: false } }).crawler.skipKnownLinks).toBe(false);
    });
});
