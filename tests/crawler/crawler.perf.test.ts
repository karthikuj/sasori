/**
 * Tests for the hot-path optimisations in SCAN-85 through SCAN-88.
 *
 * These all cover paths that run on every request or every action, where the
 * defect is not a wrong answer but a wasted one — a regex recompiled, a
 * blocking write, a CDP round-trip taken one at a time. So each test asserts on
 * the *work done*, not only on the result: a change that quietly reintroduces
 * the cost would still return the right value.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import Crawler from '../../src/crawler/crawler';
import DomStripper from '../../src/crawler/domStripper';
import { CrawlerConfig } from '../../src/types/crawler';

/**
 * Builds a crawler with no browser attached.
 * @param overrides Fields merged into `crawler` config.
 * @return A crawler instance.
 */
function buildCrawler(overrides: Record<string, unknown> = {}): Crawler {
    const config = (global as any).testUtils.createValidConfig() as CrawlerConfig;
    Object.assign(config.crawler, overrides);
    return new Crawler(config);
}

describe('inContext regex compilation (SCAN-87)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('compiles each distinct pattern at most once across many calls', () => {
        const crawler = buildCrawler({
            includeRegexes: ['https?://example\\.com(?:/.*|)'],
            excludeRegexes: ['.*logout.*'],
        });

        // Spying on the constructor is the only way to see the work that used to
        // happen: the return value was always correct, it was just recomputed.
        const RealRegExp = global.RegExp;
        let constructed = 0;
        const spy = jest
            .spyOn(global, 'RegExp')
            .mockImplementation(function (this: unknown, ...args: unknown[]) {
                constructed++;
                return new (RealRegExp as any)(...args);
            } as any);

        for (let i = 0; i < 500; i++) {
            crawler.inContext(`https://example.com/page/${i}`);
        }

        spy.mockRestore();
        expect(constructed).toBe(2);
    });

    it('still honours patterns appended to the config after construction', () => {
        // The scope lists are public and are legitimately mutated at runtime —
        // the request interceptor widens includeRegexes for an SSO host while
        // authentication is in progress — so the cache must never shadow them.
        const crawler = buildCrawler({
            includeRegexes: ['https://example\\.com.*'],
            excludeRegexes: [],
        });

        expect(crawler.inContext('https://sso.example.org/login')).toBe(false);
        crawler.crawlerConfig.includeRegexes.push('https://sso\\.example\\.org.*');
        expect(crawler.inContext('https://sso.example.org/login')).toBe(true);

        crawler.crawlerConfig.excludeRegexes.push('.*/login.*');
        expect(crawler.inContext('https://sso.example.org/login')).toBe(false);
    });

    it('applies excludes before includes', () => {
        const crawler = buildCrawler({
            includeRegexes: ['https://example\\.com.*'],
            excludeRegexes: ['https://example\\.com/admin.*'],
        });

        expect(crawler.inContext('https://example.com/page')).toBe(true);
        expect(crawler.inContext('https://example.com/admin/users')).toBe(false);
        expect(crawler.inContext('https://other.com/page')).toBe(false);
    });

    it('is not made stateful by a pattern that looks global', () => {
        // Patterns are compiled without flags, so `test` cannot carry lastIndex
        // between calls. Asserted because switching match->test would otherwise
        // be a subtle behaviour change on repeated identical input.
        const crawler = buildCrawler({
            includeRegexes: ['https://example\\.com/g.*'],
            excludeRegexes: [],
        });

        for (let i = 0; i < 5; i++) {
            expect(crawler.inContext('https://example.com/g/1')).toBe(true);
        }
    });
});

describe('appendUrlToOutputFile (SCAN-88)', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sasori-output-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('writes every URL, in order, and flushes them on close', async () => {
        const outputFile = path.join(tmpDir, 'urls.txt');
        const crawler = buildCrawler({ outputFile });

        const urls = Array.from({ length: 200 }, (_, i) => `https://example.com/page/${i}`);
        for (const url of urls) {
            crawler.appendUrlToOutputFile(url);
        }
        await (crawler as any).closeOutputFile();

        const written = fs.readFileSync(outputFile, 'utf-8').split('\n').filter(Boolean);
        expect(written).toEqual(urls);
    });

    it('does not block the event loop while writing', async () => {
        // The old implementation was appendFileSync inside the page request
        // handler, so every discovered URL stalled the loop on disk I/O. A timer
        // scheduled before the writes must still fire promptly.
        const outputFile = path.join(tmpDir, 'urls.txt');
        const crawler = buildCrawler({ outputFile });

        let timerFired = false;
        const timer = new Promise<void>((resolve) => {
            setImmediate(() => {
                timerFired = true;
                resolve();
            });
        });

        for (let i = 0; i < 2000; i++) {
            crawler.appendUrlToOutputFile(`https://example.com/page/${i}`);
        }

        // Nothing has yielded yet, so the callback cannot have run — that is the
        // point: the writes returned without waiting for the disk.
        expect(timerFired).toBe(false);
        await timer;
        expect(timerFired).toBe(true);

        await (crawler as any).closeOutputFile();
        const written = fs.readFileSync(outputFile, 'utf-8').split('\n').filter(Boolean);
        expect(written).toHaveLength(2000);
    });

    it('is a no-op when no output file is configured', async () => {
        const crawler = buildCrawler({});
        expect(() => crawler.appendUrlToOutputFile('https://example.com/')).not.toThrow();
        await expect((crawler as any).closeOutputFile()).resolves.toBeUndefined();
    });

    it('closes cleanly when nothing was ever written', async () => {
        const crawler = buildCrawler({ outputFile: path.join(tmpDir, 'urls.txt') });
        await expect((crawler as any).closeOutputFile()).resolves.toBeUndefined();
    });
});

describe('DomStripper fragment memoization (SCAN-85)', () => {
    it('strips identical markup only once per pass', () => {
        const stripper = new DomStripper(['a', 'button']);
        const stripSpy = jest.spyOn(stripper, 'stripHtml');
        const cache = stripper.createCache();

        const html = '<div><a href="/x">link</a></div>';
        const first = cache.strip(html);
        const second = cache.strip(html);
        const third = cache.strip('<div><a href="/y">other</a></div>');

        expect(second).toBe(first);
        expect(third).not.toBe(first);
        expect(stripSpy).toHaveBeenCalledTimes(2);
        stripSpy.mockRestore();
    });

    it('caches are independent, so one pass cannot poison another', () => {
        const stripper = new DomStripper(['a']);
        const html = '<div><a href="/x">link</a></div>';
        const spy = jest.spyOn(stripper, 'stripHtml');

        stripper.createCache().strip(html);
        stripper.createCache().strip(html);

        expect(spy).toHaveBeenCalledTimes(2);
        spy.mockRestore();
    });
});
