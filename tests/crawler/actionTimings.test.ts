/**
 * The per-action timing profile (SCAN-257).
 *
 * It is a profiling tool: off unless the CLI asks for it, unreachable from an
 * API scan request, and with no effect on how a crawl behaves. These tests pin
 * the numbers it reports and those three promises.
 */

import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { ActionReplay } from '../../src/crawler/actionReplay';
import { ActionTimings, formatTimingSummary, LogHistogram, TimingSummary } from '../../src/crawler/actionTimings';
import CrawlAction from '../../src/crawler/crawlAction';
import CrawlState from '../../src/crawler/crawlState';
import Crawler from '../../src/crawler/crawler';
import { ConfigValidator } from '../../src/models/configModel';
import type { CrawlerConfig, CrawlerSettings } from '../../src/types/crawler';

let tmp: string;
beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sasori-timings-'));
});
afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

function readLines(file: string): any[] {
    return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

/** A page with just enough to be counted: events and a main frame. */
function fakePage(): any {
    const page = new EventEmitter() as any;
    const frame = {};
    page.mainFrame = (): unknown => frame;
    page.frame = frame;
    return page;
}

const ACTION = { element: 'A', cssPath: 'BODY > A', actionHash: 'ah', parentStateHash: 'ps' };

describe('LogHistogram', () => {
    it('reports percentiles within about 2% of the exact value', () => {
        const h = new LogHistogram();
        for (let v = 1; v <= 1000; v++) h.add(v);

        for (const [q, exact] of [[0.5, 500], [0.9, 900], [0.99, 990]] as const) {
            expect(Math.abs(h.quantile(q) - exact) / exact).toBeLessThan(0.02);
        }
        expect(h.count).toBe(1000);
        expect(h.sum).toBe(500500);
        expect(h.max).toBe(1000);
    });

    it('is 0 when empty and never reports above the largest value', () => {
        const h = new LogHistogram();
        expect(h.quantile(0.5)).toBe(0);
        h.add(3);
        expect(h.quantile(0.99)).toBeLessThanOrEqual(3);
        h.add(-1);
        expect(h.quantile(0)).toBeGreaterThanOrEqual(0);
    });
});

describe('ActionTimings', () => {
    it('writes one line per attempt, then a summary line', async () => {
        const file = path.join(tmp, 'nested', 'run.timings.jsonl');
        const timings = new ActionTimings(file);
        const page = fakePage();
        timings.attachWindow(page, 1);

        const a = timings.begin(page, ACTION);
        page.emit('request');
        page.emit('request');
        a.markBeforeClick();
        page.emit('framenavigated', page.frame);
        a.add('clickMs', 12);
        a.settled('dom-quiet');
        a.record.outcome = 'executed';
        timings.end(a);

        const b = timings.begin(page, { ...ACTION, cssPath: 'BODY > BUTTON' });
        b.replayed('http://x/', 2);
        b.replayNavigation();
        b.markBeforeClick();
        page.emit('domcontentloaded');
        page.emit('framenavigated', page.frame);
        b.settled('cap');
        b.failed('failed');
        timings.end(b);
        timings.skippedDuplicate();

        const summary = await timings.close({ calls: 1, totalMs: 2, maxMs: 2, averageMs: 2, stateCount: 3 });
        const lines = readLines(file);

        expect(lines).toHaveLength(3);
        expect(lines[0]).toMatchObject({
            seq: 1, window: 1, outcome: 'executed', replay: false, requests: 2,
            navigated: 'same-document', clickMs: 12, settleReason: 'dom-quiet',
        });
        expect(lines[1]).toMatchObject({
            seq: 2, outcome: 'failed', replay: true, replayClicks: 2, replayNavigations: 1,
            replayBaselineUrl: 'http://x/', navigated: 'document', requests: 0,
        });
        expect(lines[2]).toEqual(summary);
        expect(summary).toMatchObject({
            summary: true, attempts: 2, windows: 1, requests: 2, replays: 1,
            replayNavigations: 1, replayClicks: 2, skippedDuplicates: 1,
            outcomes: { executed: 1, failed: 1 },
            settleReasons: { 'dom-quiet': 1, cap: 1 },
            navigations: { 'same-document': 1, document: 1 },
            replayPlanning: { calls: 1 },
        });
        expect(summary.phases.clickMs).toMatchObject({ count: 1, totalMs: 12 });
    });

    it('charges laps to phases so they add up to the attempt total', async () => {
        const file = path.join(tmp, 't.jsonl');
        const timings = new ActionTimings(file);
        const a = timings.begin(fakePage(), ACTION);
        const spin = (ms: number): void => {
            const until = Date.now() + ms;
            while (Date.now() < until) { /* busy */ }
        };
        spin(5);
        a.lap('preHashMs');
        spin(5);
        a.lap('settleMs');
        timings.end(a);
        const summary = await timings.close();
        const [line] = readLines(file);

        expect(line.preHashMs).toBeGreaterThanOrEqual(4);
        expect(line.settleMs).toBeGreaterThanOrEqual(4);
        expect(line.preHashMs + line.settleMs).toBeLessThanOrEqual(line.totalMs + 0.2);
        const shares = (summary.phases.preHashMs?.share ?? 0) + (summary.phases.settleMs?.share ?? 0);
        expect(shares).toBeGreaterThan(0.9);
        expect(shares).toBeLessThanOrEqual(1.001);
    });

    it('drops attempts that end after the file was closed, and closes twice safely', async () => {
        const file = path.join(tmp, 't.jsonl');
        const timings = new ActionTimings(file);
        const late = timings.begin(fakePage(), ACTION);
        await timings.close();
        timings.end(late);
        await timings.close();

        expect(readLines(file)).toHaveLength(1);
    });

    it('prints phase shares, replays and the settle cap rate', () => {
        const s: TimingSummary = {
            summary: true, attempts: 4, wallMs: 10_000, startupMs: 3_000, windows: 2,
            outcomes: { executed: 3, revisited: 1 }, settleReasons: { cap: 1, 'dom-quiet': 3 },
            navigations: {}, replays: 2, replayNavigations: 2, replayClicks: 5, requests: 40, skippedDuplicates: 7,
            phases: {
                totalMs: { count: 4, totalMs: 8000, p50: 2000, p90: 2500, p99: 2500, maxMs: 2600 },
                settleMs: { count: 4, totalMs: 4000, p50: 1000, p90: 3000, p99: 3000, maxMs: 3000, share: 0.5 },
                listenerProbeMs: { count: 3, totalMs: 900, p50: 300, p90: 400, p99: 400, maxMs: 400 },
            },
        };
        const text = formatTimingSummary(s).join('\n');

        expect(text).toContain('4 attempts in 10 s over 2 window(s)');
        expect(text).toContain('startup before the first action (launch, login, seeds): 3 s');
        expect(text).toContain('settle 50.0%');
        expect(text).toContain('[click] probe: 3 states');
        expect(text).toContain('replays: 2 (50.0% of attempts), 2 page loads, 5 replay clicks');
        expect(text).toContain('cap hit on 25.0%');
        expect(text).toContain('skipped duplicates 7');
    });
});

function settings(): CrawlerSettings {
    return {
        entryPoint: 'http://x/',
        eventTimeout: 1000,
        navigationTimeout: 3000,
        eventWait: 0,
        maxDuration: 0,
        elements: ['a'],
        maxChildren: 0,
        maxDepth: 5,
        authentication: { basicAuth: { enabled: false, username: '', password: '' }, recorderAuth: { enabled: false, pptrRecording: '' } },
        includeRegexes: ['.*'],
        excludeRegexes: [],
    };
}

describe('ActionReplay with a timing stopwatch', () => {
    const never = (): Promise<never> => new Promise(() => undefined);

    async function run(page: Partial<Record<string, jest.Mock>>, hash = 'ps', plan: unknown = undefined): Promise<any> {
        const file = path.join(tmp, 'r.jsonl');
        const timings = new ActionTimings(file);
        const parent = new CrawlState('http://x/', 'ps', 0, 'link');
        const action = new CrawlAction(CrawlAction.ANCHOR, 'click', 'BODY > A', 'ah', parent);
        const node = { click: jest.fn().mockResolvedValue(undefined) };
        const full = {
            url: jest.fn().mockReturnValue('http://x/'),
            waitForSelector: jest.fn().mockResolvedValue(node),
            waitForNetworkIdle: jest.fn(never),
            evaluate: jest.fn(never),
            ...page,
        };
        const manager = {
            getOptimizedReplayPlan: jest.fn(() => plan),
            unregisterActionSignature: jest.fn(),
        } as any;
        const replay = new ActionReplay(settings(), async () => hash, () => undefined);
        const timing = timings.begin(fakePage(), ACTION);
        const clicked = await replay.performAction(manager, action, full as any, timing);
        timings.end(timing);
        await timings.close();
        return { clicked, line: readLines(file)[0] };
    }

    it.each([
        ['dom-quiet', { evaluate: jest.fn().mockResolvedValue(true) }],
        ['cap', { evaluate: jest.fn().mockResolvedValue(false) }],
        ['navigated', { evaluate: jest.fn().mockRejectedValue(new Error('Execution context was destroyed')) }],
        ['network-idle', { waitForNetworkIdle: jest.fn().mockResolvedValue(undefined) }],
        ['cap', { waitForNetworkIdle: jest.fn().mockRejectedValue(new Error('Timed out')) }],
    ])('records %s as what ended the settle wait', async (reason, page) => {
        const { clicked, line } = await run(page as any);
        expect(clicked).toBe(true);
        expect(line.settleReason).toBe(reason);
        expect(line).toHaveProperty('preHashMs');
        expect(line).toHaveProperty('fillMs');
        expect(line).toHaveProperty('clickMs');
        expect(line).toHaveProperty('settleMs');
        expect(line.replay).toBe(false);
    });

    it('records a missing replay plan as replay-failed', async () => {
        const { clicked, line } = await run({}, 'somewhere-else', null);
        expect(clicked).toBe(false);
        expect(line).toMatchObject({ outcome: 'replay-failed' });
        expect(line).toHaveProperty('replayMs');
    });

    it('records the replay it made: baseline, page loads and clicks', async () => {
        const replayed = { ...new CrawlAction(CrawlAction.ANCHOR, 'click', 'BODY > NAV > A', 'x', new CrawlState('http://x/', 'root', 0, 'link')) };
        const { line } = await run(
            {
                goto: jest.fn().mockResolvedValue(undefined),
                waitForFunction: jest.fn().mockResolvedValue(undefined),
                evaluate: jest.fn().mockResolvedValue(true),
            },
            'somewhere-else',
            { baselineUrl: 'http://x/start', actionsToReplay: [replayed] },
        );
        expect(line).toMatchObject({
            replay: true, replayBaselineUrl: 'http://x/start', replayNavigations: 1, replayClicks: 1,
        });
    });

    it('records a selector that no longer resolves as failed', async () => {
        const { clicked, line } = await run({ waitForSelector: jest.fn().mockRejectedValue(new Error('gone')) });
        expect(clicked).toBe(false);
        expect(line).toMatchObject({ outcome: 'failed' });
    });
});

describe('Crawler and the timing profile', () => {
    function config(): CrawlerConfig {
        return (global as any).testUtils.createValidConfig() as CrawlerConfig;
    }

    it('is off unless the run options ask for it', () => {
        expect((new Crawler(config()) as any).timingsFile).toBeUndefined();
        expect((new Crawler(config(), { timingsFile: 'x.jsonl' }) as any).timingsFile).toBe('x.jsonl');
    });

    it('cannot be turned on through config, so an API scan request cannot set it', () => {
        const raw = config() as any;
        raw.crawler.timingsFile = '/etc/cron.d/x';
        let validated: any;
        try {
            validated = ConfigValidator.validate(raw);
        } catch {
            validated = null;
        }
        // Either rejected or dropped, never kept.
        expect(validated?.crawler?.timingsFile).toBeUndefined();
    });

    describe('classifying an attempt', () => {
        async function attempt(landsOnKnown: boolean, clicked = true): Promise<any> {
            const file = path.join(tmp, 'c.jsonl');
            const crawler = new Crawler(config(), { timingsFile: file }) as any;
            crawler.timings = new ActionTimings(file);
            const parent = new CrawlState('http://x/', 'ps', 0, 'link');
            const action = new CrawlAction(CrawlAction.ANCHOR, 'click', 'BODY > A', 'ah', parent);
            parent.crawlActions = [action];
            const known = new CrawlState('http://x/known', 'landed', 1, 'link');
            crawler.performAction = jest.fn().mockResolvedValue(clicked);
            crawler.getPageHash = jest.fn().mockResolvedValue('landed');
            crawler.inContext = (): boolean => true;
            crawler.getNewCrawlState = jest.fn().mockResolvedValue(new CrawlState('http://x/new', 'landed', 1, 'link'));
            const manager = {
                hasExecutedActionSignature: (): boolean => false,
                markActionSignatureExecuted: jest.fn(),
                unregisterActionSignature: jest.fn(),
                getStateByHash: (): unknown => (landsOnKnown ? known : undefined),
            };
            const page = { url: (): string => 'http://x/new' };
            await crawler.crawlOneAction(manager, action, page, parent);
            await crawler.timings.close();
            return readLines(file)[0];
        }

        it('records a click that found a new state as executed, with its discovery time', async () => {
            const line = await attempt(false);
            expect(line).toMatchObject({ outcome: 'executed', toState: 'landed', fromState: 'ps' });
            expect(line).toHaveProperty('hashMs');
            expect(line).toHaveProperty('discoveryMs');
        });

        it('records a click that landed on a known state as revisited', async () => {
            const line = await attempt(true);
            expect(line).toMatchObject({ outcome: 'revisited' });
            expect(line).not.toHaveProperty('discoveryMs');
        });

        it('keeps the failure when the click was never dispatched', async () => {
            const line = await attempt(true, false);
            expect(line.outcome).toBe('failed');
        });
    });
});
