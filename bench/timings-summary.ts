/**
 * Prints one or two `--timings` profiles side by side (SCAN-257): time per
 * attempt, each phase's share of window time, replays, settle-cap hits and
 * outcomes. With two files it adds the change, so a crawl-speed ticket can
 * attach a before-and-after table.
 *
 * Usage: node dist/bench/timings-summary.js <before.jsonl> [after.jsonl]
 * (or `make timings-summary BEFORE=... AFTER=...`).
 */

import fs from 'fs';
import path from 'path';

import { DISCOVERY_PARTS, PHASES, TimingSummary } from '../src/crawler/actionTimings';

/** The summary line is the file's last line. */
export function readSummary(file: string): TimingSummary {
    const text = fs.readFileSync(file, 'utf8').trimEnd();
    const last = text.slice(text.lastIndexOf('\n') + 1);
    const parsed = JSON.parse(last) as Partial<TimingSummary>;
    if (parsed.summary !== true) {
        throw new Error(`${file}: no summary line (was the crawl killed before it finished?)`);
    }
    return parsed as TimingSummary;
}

type Row = [label: string, ...values: (number | undefined)[]];

/** The comparison rows for one or more summaries. */
export function summaryRows(summaries: TimingSummary[]): { rows: Row[]; format: Record<string, 'ms' | 'pct' | 'n'> } {
    const format: Record<string, 'ms' | 'pct' | 'n'> = {};
    const rows: Row[] = [];
    const add = (label: string, kind: 'ms' | 'pct' | 'n', pick: (s: TimingSummary) => number | undefined): void => {
        format[label] = kind;
        rows.push([label, ...summaries.map(pick)]);
    };
    const attempts = (s: TimingSummary): number => Math.max(1, s.attempts);
    const settled = (s: TimingSummary): number => Math.max(1, Object.values(s.settleReasons).reduce((a, b) => a + b, 0));

    add('wall time (s)', 'n', (s) => s.wallMs / 1000);
    add('startup before first action (s)', 'n', (s) => (s.startupMs ?? 0) / 1000);
    add('attempts', 'n', (s) => s.attempts);
    add('new states (executed)', 'n', (s) => s.outcomes.executed ?? 0);
    add('window time per new state (ms)', 'ms', (s) => (s.phases.totalMs?.totalMs ?? 0) / Math.max(1, s.outcomes.executed ?? 0));
    add('attempt p50 (ms)', 'ms', (s) => s.phases.totalMs?.p50);
    add('attempt p90 (ms)', 'ms', (s) => s.phases.totalMs?.p90);
    for (const phase of PHASES) {
        add(`share: ${phase.replace(/Ms$/, '')}`, 'pct', (s) => s.phases[phase]?.share ?? 0);
    }
    for (const part of DISCOVERY_PARTS) {
        add(`${part.replace(/Ms$/, '')} p50 (ms)`, 'ms', (s) => s.phases[part]?.p50);
    }
    add('replays per attempt', 'pct', (s) => s.replays / attempts(s));
    add('replay page loads', 'n', (s) => s.replayNavigations);
    add('settle cap hits', 'pct', (s) => (s.settleReasons.cap ?? 0) / settled(s));
    add('revisited', 'pct', (s) => (s.outcomes.revisited ?? 0) / attempts(s));
    add('failed', 'pct', (s) => ((s.outcomes.failed ?? 0) + (s.outcomes['replay-failed'] ?? 0)) / attempts(s));
    add('requests per attempt', 'n', (s) => s.requests / attempts(s));
    add('skipped duplicates', 'n', (s) => s.skippedDuplicates);
    add('known links not clicked', 'n', (s) => s.skippedKnownLinks ?? 0);
    return { rows, format };
}

function show(v: number | undefined, kind: 'ms' | 'pct' | 'n'): string {
    if (v === undefined) return '—';
    if (kind === 'pct') return `${(v * 100).toFixed(1)}%`;
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** The table as Markdown, ready to paste into a ticket. */
export function renderTable(labels: string[], summaries: TimingSummary[]): string {
    const { rows, format } = summaryRows(summaries);
    const two = summaries.length === 2;
    const head = ['', ...labels, ...(two ? ['change'] : [])];
    const lines = [`| ${head.join(' | ')} |`, `|${head.map(() => ' -- ').join('|')}|`];
    for (const [label, ...values] of rows) {
        const kind = format[label] ?? 'n';
        const cells = values.map((v) => show(v, kind));
        if (two) {
            const [a, b] = values;
            if (a === undefined || b === undefined) {
                cells.push('—');
            } else if (kind === 'pct') {
                cells.push(`${((b - a) * 100).toFixed(1)} pts`);
            } else {
                cells.push(a === 0 ? '—' : `${(((b - a) / a) * 100).toFixed(0)}%`);
            }
        }
        lines.push(`| ${label} | ${cells.join(' | ')} |`);
    }
    return lines.join('\n');
}

if (require.main === module) {
    const files = process.argv.slice(2);
    if (files.length < 1 || files.length > 2) {
        console.error('usage: timings-summary <before.jsonl> [after.jsonl]');
        process.exit(2);
    }
    const summaries = files.map(readSummary);
    console.log(renderTable(files.map((f) => path.basename(f)), summaries));
}
