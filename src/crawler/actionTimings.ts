/**
 * Per-action timing for profiling a crawl (SCAN-257).
 *
 * A crawl's totals (states, seconds, requests) cannot say where its time goes,
 * so every crawl-speed change used to be judged on estimates. With
 * `--timings <file>` on the CLI, each attempted action gets one JSON line: how
 * long it spent replaying back to its parent state, filling inputs, clicking,
 * waiting for the page to settle, hashing, and discovering the new state's
 * actions. One summary line follows at the end of the crawl.
 *
 * It is a profiling tool, not a production feature:
 *
 * - **Off unless asked for.** Only the CLI can turn it on; the setting is not
 *   in the config schema, so an API scan request cannot enable it or make the
 *   server write a file. When it is off no `ActionTimings` exists, and every
 *   call site is an optional call on `null`, which skips its arguments too.
 * - **No effect on what the crawl finds.** It adds no requests and no page
 *   evaluations, and the inventory and crawl graph never see it, so both stay
 *   byte-identical with it on.
 * - **Constant memory.** Records are streamed to disk as they finish, and the
 *   percentiles come from fixed-size log histograms, so a ten-hour crawl's
 *   profile costs the same memory as a ten-minute one's.
 */

import fs from 'fs';
import path from 'path';
import { performance } from 'perf_hooks';
import type { Page } from 'puppeteer';

/** How an attempt ended. */
export type AttemptOutcome =
    | 'executed'
    | 'revisited'
    | 'out-of-scope'
    | 'failed'
    | 'replay-failed'
    | 'interrupted';

/**
 * What ended the wait after a click: the DOM stayed quiet, the network went
 * idle, the 3-second cap ran out (the page never went quiet), or the page's
 * document went away mid-wait (a full navigation).
 */
export type SettleReason = 'dom-quiet' | 'network-idle' | 'cap' | 'navigated';

/** What the click did to the page's location. */
export type NavigationKind = 'document' | 'same-document' | 'none';

/** The phases an attempt's time is split into, in the order they run. */
export const PHASES = [
    'preHashMs',
    'replayMs',
    'fillMs',
    'clickMs',
    'settleMs',
    'hashMs',
    'discoveryMs',
] as const;

/** Parts of `discoveryMs`, reported separately so the `[click]` probe is visible. */
export const DISCOVERY_PARTS = [
    'listenerProbeMs',
    'selectorMs',
    'snapshotMs',
    'stripMs',
    'inputsMs',
] as const;

export type PhaseField = typeof PHASES[number] | typeof DISCOVERY_PARTS[number] | 'totalMs';

/** One line of the timing file per attempted action. */
export interface AttemptRecord {
    seq: number;
    window: number;
    /** Milliseconds since the crawl started, when the attempt began. */
    t: number;
    fromState: string;
    actionHash: string;
    element: string;
    cssPath: string;
    outcome: AttemptOutcome;
    toState?: string;
    /** Whether the window had to get back to `fromState` first. */
    replay: boolean;
    replayNavigations?: number;
    replayClicks?: number;
    replayBaselineUrl?: string;
    settleReason?: SettleReason;
    navigated: NavigationKind;
    /** Requests the window made during the attempt, replay included. */
    requests: number;
    totalMs: number;
    preHashMs?: number;
    replayMs?: number;
    fillMs?: number;
    clickMs?: number;
    settleMs?: number;
    hashMs?: number;
    discoveryMs?: number;
    listenerProbeMs?: number;
    selectorMs?: number;
    snapshotMs?: number;
    stripMs?: number;
    inputsMs?: number;
}

/** Per-window counters, fed by page listeners that exist only while timing is on. */
interface WindowCounters {
    index: number;
    requests: number;
    documents: number;
    frameNavigations: number;
}

/**
 * A histogram with logarithmic buckets: each bucket is 2% wider than the one
 * before, so any percentile is within about 1% of the true value, and 1,024
 * buckets cover 0.1 ms to far beyond any crawl. Memory is fixed however many
 * values it sees, which is the point: an exact percentile would need every
 * value kept.
 */
export class LogHistogram {
    private static readonly BUCKETS = 1024;
    private static readonly RESOLUTION_MS = 0.1;
    private static readonly LOG_GROWTH = Math.log(1.02);

    private readonly counts = new Uint32Array(LogHistogram.BUCKETS);
    count = 0;
    sum = 0;
    max = 0;

    add(ms: number): void {
        const v = ms > 0 ? ms : 0;
        const idx = Math.min(
            LogHistogram.BUCKETS - 1,
            Math.floor(Math.log1p(v / LogHistogram.RESOLUTION_MS) / LogHistogram.LOG_GROWTH),
        );
        this.counts[idx] = (this.counts[idx] ?? 0) + 1;
        this.count += 1;
        this.sum += v;
        if (v > this.max) this.max = v;
    }

    /**
     * The value at quantile `q` (0..1), as its bucket's midpoint, never above
     * the largest value seen. 0 when empty.
     */
    quantile(q: number): number {
        if (this.count === 0) return 0;
        const rank = Math.max(1, Math.ceil(q * this.count));
        let seen = 0;
        for (let i = 0; i < LogHistogram.BUCKETS; i++) {
            seen += this.counts[i] ?? 0;
            if (seen >= rank) {
                const mid = LogHistogram.RESOLUTION_MS * Math.expm1((i + 0.5) * LogHistogram.LOG_GROWTH);
                return Math.min(mid, this.max);
            }
        }
        return this.max;
    }
}

/** Per-phase figures in the summary line. */
export interface PhaseSummary {
    count: number;
    totalMs: number;
    p50: number;
    p90: number;
    p99: number;
    maxMs: number;
    /** Share of all attempts' window time, 0..1. Absent for discovery parts and the total. */
    share?: number;
}

/** The last line of the timing file. */
export interface TimingSummary {
    summary: true;
    attempts: number;
    wallMs: number;
    /**
     * When the first action began, ms after the crawl started: browser launch,
     * login and loading the seed pages. Not part of any attempt.
     */
    startupMs: number;
    windows: number;
    outcomes: Record<string, number>;
    settleReasons: Record<string, number>;
    navigations: Record<string, number>;
    replays: number;
    replayNavigations: number;
    replayClicks: number;
    requests: number;
    /** Frontier actions skipped because a copy of the widget was already clicked. */
    skippedDuplicates: number;
    /**
     * Links not clicked because the crawl already had their page (SCAN-258).
     * Optional so profiles written before it still load.
     */
    skippedKnownLinks?: number;
    phases: Record<string, PhaseSummary>;
    replayPlanning?: { calls: number; totalMs: number; maxMs: number; averageMs: number; stateCount: number };
}

function round(ms: number): number {
    return Math.round(ms * 10) / 10;
}

/**
 * The stopwatch for one attempt. `lap` charges the time since the previous lap
 * to a phase, so the phases add up to the attempt's total without gaps.
 */
export class AttemptTiming {
    readonly record: AttemptRecord;
    private readonly startedAt: number;
    private last: number;
    private readonly counters: WindowCounters | undefined;
    private readonly requestsAtStart: number;
    private documentsAtClick = 0;
    private frameNavigationsAtClick = 0;

    constructor(record: AttemptRecord, startedAt: number, counters: WindowCounters | undefined) {
        this.record = record;
        this.startedAt = startedAt;
        this.last = startedAt;
        this.counters = counters;
        this.requestsAtStart = counters?.requests ?? 0;
        this.markBeforeClick();
    }

    /** Charges the time since the last lap to `field`. */
    lap(field: PhaseField): void {
        const now = performance.now();
        this.add(field, now - this.last);
        this.last = now;
    }

    /** Adds `ms` to `field` without moving the lap clock (for nested parts). */
    add(field: PhaseField, ms: number): void {
        this.record[field] = round((this.record[field] ?? 0) + ms);
    }

    /** Records that the window had to replay, and how. */
    replayed(baselineUrl: string, clicks: number): void {
        this.record.replay = true;
        this.record.replayBaselineUrl = baselineUrl;
        this.record.replayClicks = clicks;
        this.record.replayNavigations = 0;
    }

    /** Counts one full page load made while replaying. */
    replayNavigation(): void {
        this.record.replayNavigations = (this.record.replayNavigations ?? 0) + 1;
    }

    /** Sets the outcome when the action failed before its click was dispatched. */
    failed(outcome: 'failed' | 'replay-failed'): void {
        this.record.outcome = outcome;
    }

    settled(reason: SettleReason): void {
        this.record.settleReason = reason;
    }

    /** Snapshots navigation counters, so only the action's own click is judged. */
    markBeforeClick(): void {
        this.documentsAtClick = this.counters?.documents ?? 0;
        this.frameNavigationsAtClick = this.counters?.frameNavigations ?? 0;
    }

    /** Fills in the totals. Called once, when the attempt ends. */
    finish(): AttemptRecord {
        const c = this.counters;
        if (c) {
            this.record.requests = c.requests - this.requestsAtStart;
            this.record.navigated = c.documents > this.documentsAtClick
                ? 'document'
                : c.frameNavigations > this.frameNavigationsAtClick ? 'same-document' : 'none';
        }
        this.record.totalMs = round(performance.now() - this.startedAt);
        return this.record;
    }
}

/** What `begin` needs to know about the action. */
export interface AttemptAction {
    element: string;
    cssPath: string;
    actionHash: string;
    parentStateHash: string;
}

/**
 * Collects attempt timings for one crawl and streams them to a JSON Lines file.
 */
export class ActionTimings {
    private readonly stream: fs.WriteStream;
    private readonly startedAt = performance.now();
    private seq = 0;
    private firstAttemptAt: number | null = null;
    private readonly windows = new WeakMap<Page, WindowCounters>();
    private readonly windowIndexes = new Set<number>();
    private readonly histograms = new Map<PhaseField, LogHistogram>();
    private readonly outcomes: Record<string, number> = {};
    private readonly settleReasons: Record<string, number> = {};
    private readonly navigations: Record<string, number> = {};
    private replays = 0;
    private replayNavigations = 0;
    private replayClicks = 0;
    private requests = 0;
    private skippedDuplicates = 0;
    private skippedKnownLinks = 0;
    private closed = false;

    /**
     * @param file - Where to write. Created (with its directory) and truncated.
     */
    constructor(readonly file: string) {
        fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
        // A large buffer and no per-line flush: the writer must stay off the
        // crawl's critical path. Lines reach the disk in big batches.
        this.stream = fs.createWriteStream(file, { flags: 'w', highWaterMark: 1 << 16 });
        this.stream.on('error', () => undefined);
    }

    /**
     * Counts a window's requests and navigations. Passive listeners: they
     * never touch the request, so interception behaves exactly as without them.
     */
    attachWindow(page: Page, index: number): void {
        const counters: WindowCounters = { index, requests: 0, documents: 0, frameNavigations: 0 };
        this.windows.set(page, counters);
        this.windowIndexes.add(index);
        page.on('request', () => {
            counters.requests += 1;
        });
        page.on('domcontentloaded', () => {
            counters.documents += 1;
        });
        page.on('framenavigated', (frame) => {
            if (frame === page.mainFrame()) counters.frameNavigations += 1;
        });
    }

    /** Starts timing one attempt on `page`. */
    begin(page: Page, action: AttemptAction): AttemptTiming {
        const now = performance.now();
        const counters = this.windows.get(page);
        this.seq += 1;
        if (this.firstAttemptAt === null) this.firstAttemptAt = now;
        const record: AttemptRecord = {
            seq: this.seq,
            window: counters?.index ?? -1,
            t: Math.round(now - this.startedAt),
            fromState: action.parentStateHash,
            actionHash: action.actionHash,
            element: action.element,
            cssPath: action.cssPath,
            outcome: 'interrupted',
            replay: false,
            navigated: 'none',
            requests: 0,
            totalMs: 0,
        };
        return new AttemptTiming(record, now, counters);
    }

    /** Counts a frontier action skipped as a duplicate (no browser work, no line). */
    skippedDuplicate(): void {
        this.skippedDuplicates += 1;
    }

    /** Counts a link not clicked because its page is known (no browser work, no line). */
    skippedKnownLink(): void {
        this.skippedKnownLinks += 1;
    }

    /** Finishes an attempt: folds it into the summary and writes its line. */
    end(timing: AttemptTiming): void {
        if (this.closed) return;
        const r = timing.finish();
        this.outcomes[r.outcome] = (this.outcomes[r.outcome] ?? 0) + 1;
        this.navigations[r.navigated] = (this.navigations[r.navigated] ?? 0) + 1;
        if (r.settleReason) {
            this.settleReasons[r.settleReason] = (this.settleReasons[r.settleReason] ?? 0) + 1;
        }
        if (r.replay) {
            this.replays += 1;
            this.replayNavigations += r.replayNavigations ?? 0;
            this.replayClicks += r.replayClicks ?? 0;
        }
        this.requests += r.requests;
        for (const field of [...PHASES, ...DISCOVERY_PARTS, 'totalMs'] as const) {
            const v = r[field];
            if (v === undefined) continue;
            let h = this.histograms.get(field);
            if (!h) {
                h = new LogHistogram();
                this.histograms.set(field, h);
            }
            h.add(v);
        }
        this.stream.write(JSON.stringify(r) + '\n');
    }

    /** The summary as it stands. */
    summary(replayPlanning?: TimingSummary['replayPlanning']): TimingSummary {
        const total = this.histograms.get('totalMs')?.sum ?? 0;
        const phases: Record<string, PhaseSummary> = {};
        for (const field of ['totalMs', ...PHASES, ...DISCOVERY_PARTS] as const) {
            const h = this.histograms.get(field);
            if (!h) continue;
            const p: PhaseSummary = {
                count: h.count,
                totalMs: round(h.sum),
                p50: round(h.quantile(0.5)),
                p90: round(h.quantile(0.9)),
                p99: round(h.quantile(0.99)),
                maxMs: round(h.max),
            };
            if ((PHASES as readonly string[]).includes(field) && total > 0) {
                p.share = Math.round((h.sum / total) * 1000) / 1000;
            }
            phases[field] = p;
        }
        return {
            summary: true,
            attempts: this.seq,
            wallMs: Math.round(performance.now() - this.startedAt),
            startupMs: Math.round((this.firstAttemptAt ?? performance.now()) - this.startedAt),
            windows: this.windowIndexes.size,
            outcomes: { ...this.outcomes },
            settleReasons: { ...this.settleReasons },
            navigations: { ...this.navigations },
            replays: this.replays,
            replayNavigations: this.replayNavigations,
            replayClicks: this.replayClicks,
            requests: this.requests,
            skippedDuplicates: this.skippedDuplicates,
            skippedKnownLinks: this.skippedKnownLinks,
            phases,
            ...(replayPlanning ? { replayPlanning } : {}),
        };
    }

    /**
     * Writes the summary line and closes the file. Later `end` calls (a
     * window still unwinding) are dropped. Safe to call twice.
     */
    async close(replayPlanning?: TimingSummary['replayPlanning']): Promise<TimingSummary> {
        const summary = this.summary(replayPlanning);
        if (this.closed) return summary;
        this.closed = true;
        this.stream.write(JSON.stringify(summary) + '\n');
        await new Promise<void>((resolve) => this.stream.end(resolve));
        return summary;
    }
}

/**
 * Lines for the end-of-crawl console summary: time per attempt, each phase's
 * share, replays, and how often the settle wait hit its cap.
 */
export function formatTimingSummary(s: TimingSummary): string[] {
    const pct = (x: number | undefined): string => `${((x ?? 0) * 100).toFixed(1)}%`;
    const total = s.phases.totalMs;
    const lines = [
        `${s.attempts} attempts in ${(s.wallMs / 1000).toFixed(0)} s over ${s.windows} window(s); ` +
            `per attempt p50 ${total?.p50 ?? 0} ms, p90 ${total?.p90 ?? 0} ms, p99 ${total?.p99 ?? 0} ms`,
        `  startup before the first action (launch, login, seeds): ${(s.startupMs / 1000).toFixed(0)} s`,
    ];
    lines.push('  share of window time: ' + PHASES
        .filter((f) => s.phases[f])
        .map((f) => `${f.replace(/Ms$/, '')} ${pct(s.phases[f]?.share)}`)
        .join(', '));
    const probe = s.phases.listenerProbeMs;
    if (probe) {
        lines.push(`  [click] probe: ${probe.count} states, p50 ${probe.p50} ms, p90 ${probe.p90} ms, total ${(probe.totalMs / 1000).toFixed(0)} s`);
    }
    const attempts = Math.max(1, s.attempts);
    lines.push(
        `  replays: ${s.replays} (${pct(s.replays / attempts)} of attempts), ` +
        `${s.replayNavigations} page loads, ${s.replayClicks} replay clicks`,
    );
    const settled = Object.values(s.settleReasons).reduce((a, b) => a + b, 0);
    lines.push(
        `  settle: ${Object.entries(s.settleReasons).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}` +
        (settled > 0 ? ` (cap hit on ${pct((s.settleReasons.cap ?? 0) / settled)})` : ''),
    );
    lines.push(`  outcomes: ${Object.entries(s.outcomes).sort().map(([k, v]) => `${k} ${v}`).join(', ')}; skipped duplicates ${s.skippedDuplicates}, known links not clicked ${s.skippedKnownLinks ?? 0}`);
    return lines;
}
