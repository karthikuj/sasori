/**
 * The before-and-after table every crawl-speed ticket attaches (SCAN-257).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import { readSummary, renderTable } from '../../bench/timings-summary';
import type { TimingSummary } from '../../src/crawler/actionTimings';

function summary(over: Partial<TimingSummary> = {}): TimingSummary {
    return {
        summary: true, attempts: 100, wallMs: 60_000, startupMs: 5_000, windows: 2,
        outcomes: { executed: 40, revisited: 50, failed: 10 },
        settleReasons: { 'dom-quiet': 75, cap: 25 }, navigations: {},
        replays: 30, replayNavigations: 30, replayClicks: 45, requests: 5000, skippedDuplicates: 3,
        phases: {
            totalMs: { count: 100, totalMs: 100_000, p50: 900, p90: 2000, p99: 4000, maxMs: 5000 },
            settleMs: { count: 100, totalMs: 50_000, p50: 500, p90: 3000, p99: 3000, maxMs: 3000, share: 0.5 },
            listenerProbeMs: { count: 40, totalMs: 12_000, p50: 300, p90: 500, p99: 600, maxMs: 700 },
        },
        ...over,
    };
}

describe('timings-summary', () => {
    it('reads the summary from the last line, and refuses a file without one', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sasori-ts-'));
        try {
            const good = path.join(dir, 'a.jsonl');
            fs.writeFileSync(good, '{"seq":1}\n' + JSON.stringify(summary()) + '\n');
            expect(readSummary(good).attempts).toBe(100);

            const cut = path.join(dir, 'b.jsonl');
            fs.writeFileSync(cut, '{"seq":1}\n');
            expect(() => readSummary(cut)).toThrow(/no summary line/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('renders one profile', () => {
        const table = renderTable(['run'], [summary()]);
        expect(table).toContain('| window time per new state (ms) | 2500 |');
        expect(table).toContain('| startup before first action (s) | 5 |');
        expect(table).toContain('| share: settle | 50.0% |');
        expect(table).toContain('| settle cap hits | 25.0% |');
        expect(table).toContain('| listenerProbe p50 (ms) | 300 |');
        expect(table).not.toContain('change');
    });

    it('compares two profiles with the change', () => {
        const after = summary({
            outcomes: { executed: 40, revisited: 50, failed: 10 },
            phases: {
                totalMs: { count: 100, totalMs: 50_000, p50: 450, p90: 1000, p99: 2000, maxMs: 2500 },
                settleMs: { count: 100, totalMs: 15_000, p50: 150, p90: 600, p99: 900, maxMs: 1000, share: 0.3 },
            },
        });
        const table = renderTable(['before', 'after'], [summary(), after]);
        expect(table).toContain('| window time per new state (ms) | 2500 | 1250 | -50% |');
        expect(table).toContain('| share: settle | 50.0% | 30.0% | -20.0 pts |');
        expect(table).toContain('| listenerProbe p50 (ms) | 300 | — | — |');
    });
});
