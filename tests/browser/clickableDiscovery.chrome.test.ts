/**
 * `[click]` discovery end to end in real Chrome (SCAN-256).
 *
 * A fixture page carries real listeners of every kind, attached by script the
 * way frameworks do. `findClickableNodes` runs against it unchanged, over a raw
 * DevTools-protocol connection (Jest cannot load Puppeteer, so a small adapter
 * gives it the `send`, `evaluate` and `$$eval` it uses), and the CSS paths it
 * returns are resolved back to elements to check exactly what was found.
 *
 * Needs Chrome (Puppeteer downloads it on install). Set
 * SASORI_SKIP_REAL_BROWSER=1 to skip where none is available. Skipped under
 * coverage too: coverage counters inside page-side functions break them there.
 */

import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { CLICKABLE_ATTR, ClickableProbeStats, findClickableNodes, LISTENER_ATTR } from '../../src/crawler/clickableDiscovery';
import DomPath from '../../src/crawler/domPath';

const instrumented = DomPath.prototype.getCssPaths.toString().includes('cov_');
const realBrowser = process.env.SASORI_SKIP_REAL_BROWSER === '1' || instrumented ? describe.skip : describe;

const PAGE = `<!doctype html><html><head><style>
  .ptr { cursor: pointer; }
  .row { display: contents; }
</style></head><body>
<a href="/x" data-t="link">a link</a>
<button data-t="btn">a button</button>
<div data-t="plain">click listener</div>
<span data-t="md">mousedown listener</span>
<div data-t="pd">pointerdown listener</div>
<div data-t="mu">mouseup listener</div>
<div>no attributes, click listener</div>
<div class="row" data-t="row-contents"><span class="ptr" data-t="row-a">row item A</span><span class="ptr" data-t="row-b">row item B</span></div>
<ul data-t="list"><li class="ptr" data-t="li1">1</li><li class="ptr" data-t="li2">2</li><li class="ptr" data-t="li3">3</li></ul>
<div class="ptr" data-t="card"><span data-t="card-inner">inherits the card's pointer</span></div>
<div data-t="react-root">
  <span class="ptr" data-t="react-md">mousedown handled at the root</span>
  <div data-t="react-onclick">onclick property, as React sets it</div>
</div>
<div role="button" data-t="role-btn">role=button, no listener</div>
<span tabindex="0" data-t="tab0">tabindex 0</span>
<span tabindex="-1" data-t="tabneg">tabindex -1</span>
<label class="ptr" data-t="label">a label <input type="checkbox" data-t="checkbox"></label>
<div role="alert" data-t="alert">alert with a click listener</div>
<div aria-live="polite" data-t="live">live region with a click listener</div>
<a href="/y" class="ptr"><span class="ptr" data-t="in-link">inside a link</span></a>
<a href="/z"><span data-t="in-link-listener">listener inside a link</span></a>
<div style="display:none" data-t="hidden">hidden, click listener</div>
<div data-t="host"></div>
<div class="ptr" data-t="pointer-only">pointer, no listener</div>
<div data-t="scroll-only">scroll listener only</div>
<script>
  const on = (t, type) => document.querySelector('[data-t="' + t + '"]').addEventListener(type, () => {});
  on('link', 'click'); on('btn', 'click');
  on('plain', 'click'); on('md', 'mousedown'); on('pd', 'pointerdown'); on('mu', 'mouseup');
  [...document.querySelectorAll('div')].find((d) => d.attributes.length === 0).addEventListener('click', () => {});
  on('row-contents', 'click'); on('list', 'click'); on('card', 'click');
  const root = document.querySelector('[data-t="react-root"]');
  for (const type of ['click','mousedown','mouseup','pointerdown','pointerup','keydown','keyup','focusin','focusout',
      'input','change','submit','dragstart','drop','touchstart','touchend','wheel','scroll','copy','paste','select','contextmenu']) {
    root.addEventListener(type, () => {});
  }
  document.querySelector('[data-t="react-onclick"]').onclick = () => {};
  on('alert', 'click'); on('live', 'click'); on('in-link-listener', 'click'); on('hidden', 'click');
  on('scroll-only', 'scroll');
  document.body.addEventListener('click', () => {});
  document.documentElement.addEventListener('mousedown', () => {});
  const shadow = document.querySelector('[data-t="host"]').attachShadow({ mode: 'open' });
  shadow.innerHTML = '<div class="ptr" data-t="shadow">inside a shadow root</div>';
  shadow.firstChild.addEventListener('click', () => {});
</script>
</body></html>`;

/** A minimal DevTools-protocol client on one page target. */
async function openPage(browserWs: string, url: string) {
    const ws = new WebSocket(browserWs);
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
    });
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data));
        const waiter = msg.id !== undefined ? pending.get(msg.id) : undefined;
        if (!waiter) return;
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`));
        else waiter.resolve(msg.result);
    };
    const raw = (method: string, params: object = {}, sessionId?: string): Promise<any> => {
        const id = nextId++;
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    };

    const { targetId } = await raw('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await raw('Target.attachToTarget', { targetId, flatten: true });
    const send = (method: string, params: object = {}) => raw(method, params, sessionId);
    await send('Page.enable');
    await send('Page.navigate', { url });
    // Wait for the fixture's own script to have run.
    for (let i = 0; i < 100; i++) {
        const { result } = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
        if (result.value === 'complete') break;
        await new Promise((r) => setTimeout(r, 20));
    }
    const evaluate = async (expression: string): Promise<any> => {
        const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (out.exceptionDetails) {
            throw new Error(`page threw: ${out.exceptionDetails.exception?.description ?? out.exceptionDetails.text}`);
        }
        return out.result.value;
    };
    const page = {
        evaluate: (fn: (...a: any[]) => unknown, ...args: unknown[]) =>
            evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`),
        $$eval: (selector: string, fn: (...a: any[]) => unknown) =>
            evaluate(`(${fn.toString()})(Array.from(document.querySelectorAll(${JSON.stringify(selector)})))`),
    };
    await send('DOM.enable');
    await send('Runtime.enable');
    return { client: { send }, page, evaluate, close: () => ws.close() };
}

realBrowser('[click] discovery in real Chrome (SCAN-256)', () => {
    let child: ChildProcess;
    let dir: string;
    let found: string[];
    let stats: ClickableProbeStats;
    let leftover: number;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sasori-click-'));
        const pagesFile = path.join(dir, 'pages.json');
        fs.writeFileSync(pagesFile, JSON.stringify({ '/probe.html': PAGE }));
        child = spawn(process.execPath, [path.join(__dirname, 'realChrome', 'chromeServer.mjs'), pagesFile], {
            stdio: ['pipe', 'pipe', 'inherit'],
        });
        const line = await new Promise<string>((resolve, reject) => {
            let buf = '';
            child.stdout!.on('data', (d) => {
                buf += d;
                const nl = buf.indexOf('\n');
                if (nl >= 0) resolve(buf.slice(0, nl));
            });
            child.on('exit', (code) => reject(new Error(`chromeServer exited ${code}`)));
        });
        const { browserWs, origin } = JSON.parse(line);
        const tab = await openPage(browserWs, `${origin}/probe.html`);
        try {
            const paths = await findClickableNodes(
                tab.page as any,
                tab.client as any,
                'click',
                ['a', 'button', 'input[type="submit"]'],
                (s) => {
                    stats = s;
                },
            );
            // Resolve every path back to the one element it names.
            found = await tab.evaluate(`(${((ps: string[]) => ps.map((p) => {
                const els = Array.from((globalThis as any).document.querySelectorAll(p)) as any[];
                if (els.length !== 1) return `!${els.length} matches for ${p}`;
                return els[0].getAttribute('data-t') ?? els[0].textContent.trim();
            })).toString()})(${JSON.stringify(paths)})`);
            leftover = await tab.evaluate(`(() => {
                const sel = '[${LISTENER_ATTR}], [${CLICKABLE_ATTR}]';
                const host = document.querySelector('[data-t="host"]');
                return document.querySelectorAll(sel).length + host.shadowRoot.querySelectorAll(sel).length;
            })()`);
        } finally {
            tab.close();
        }
    }, 120_000);

    afterAll(() => {
        child?.stdin?.end();
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('finds every kind of control, in document order, each path naming one element', () => {
        expect(found).toEqual([
            'plain',
            'md',
            'pd',
            'mu',
            'no attributes, click listener',
            'row-a',
            'row-b',
            'li1',
            'li2',
            'li3',
            'card',
            'react-md',
            'react-onclick',
            'role-btn',
            'tab0',
            'in-link-listener',
            'hidden',
            'pointer-only',
        ]);
    });

    it.each([
        ['link', 'an <a> (covered)'],
        ['btn', 'a <button> (covered)'],
        ['row-contents', 'a delegated row with no box (its items are found instead)'],
        ['list', 'a delegated list (its items are found instead)'],
        ['card-inner', 'a child that only inherits its parent\'s pointer'],
        ['react-root', 'a framework delegation root'],
        ['tabneg', 'tabindex -1'],
        ['label', 'a <label>'],
        ['checkbox', 'a form field'],
        ['alert', 'a live region (role=alert)'],
        ['live', 'a live region (aria-live)'],
        ['in-link', 'a lookalike inside a link'],
        ['shadow', 'an element inside a shadow root (no CSS path reaches it)'],
        ['scroll-only', 'an element with no activation listener'],
    ])('does not find %s: %s', (id) => {
        expect(found).not.toContain(id);
    });

    it('never finds html or body', () => {
        expect(found.some((f) => f.startsWith('!'))).toBe(false);
        expect(found).toHaveLength(18);
    });

    it('leaves no mark behind, shadow roots included', () => {
        expect(leftover).toBe(0);
    });

    it('costs a fixed number of calls plus one per uncovered listener element', () => {
        // Listener elements left after dropping covered ones and the delegation
        // root: plain, md, pd, mu, no-attrs, row-contents, list, card,
        // react-onclick, alert, live, in-link-listener, hidden, shadow, body,
        // html = 16 marks; 10 fixed calls.
        expect(stats.cdpCalls).toBeLessThanOrEqual(10 + 16);
        expect(stats.covered).toBe(2);
    });
});
