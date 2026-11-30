/**
 * Where a link leads, as real Chrome resolves it (SCAN-258).
 *
 * Skipping a link to a known page is only safe if Sasori computes the same URL
 * the click would follow. That is the browser's job (the `<a>` element's `href`
 * property), so these cases run {@link snapshotActionNodes}, the exact function
 * discovery evaluates in the page, in headless Chrome against pages served
 * from a local fixture server, then apply {@link skippableLinkDestination}.
 *
 * Needs Chrome (Puppeteer downloads it on install). Set
 * SASORI_SKIP_REAL_BROWSER=1 to skip where none is available.
 */

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { snapshotActionNodes } from '../../src/crawler/actionSnapshot';
import { AnchorSnapshot, skippableLinkDestination } from '../../src/crawler/knownLinks';

const realBrowser = process.env.SASORI_SKIP_REAL_BROWSER === '1' ? describe.skip : describe;

/** Page path → HTML. Each link has an id; `{{ORIGIN}}` and `{{HOST}}` are the server's. */
const PAGES: Record<string, string> = {
    // No <base>: relative URLs resolve against the document URL.
    '/dir/plain.html': `<!doctype html><body>
        <a id="rel" href="b/c">rel</a>
        <a id="root" href="/top">root</a>
        <a id="dots" href="../up/./x/../y">dots</a>
        <a id="dot" href="./same">dot</a>
        <a id="query" href="?q=1&amp;r=2">query only</a>
        <a id="emptyq" href="/a?">empty query</a>
        <a id="empty" href="">empty href</a>
        <a id="hash" href="#">hash only</a>
        <a id="frag" href="#section">fragment</a>
        <a id="otherfrag" href="/other#section">other page fragment</a>
        <a id="spaces" href="  /spaced/path  ">spaces</a>
        <a id="newline" href="/new
line">newline</a>
        <a id="unicode" href="/café/ü?x=ä">unicode</a>
        <a id="encoded" href="/caf%C3%A9">encoded</a>
        <a id="upper" href="HTTP://{{HOST}}/UPPER">upper scheme</a>
        <a id="defport" href="http://example.test:80/p">default port</a>
        <a id="protorel" href="//example.test/proto">protocol-relative</a>
        <a id="abs" href="{{ORIGIN}}/abs">absolute</a>
        <a id="js" href="javascript:void(0)">js</a>
        <a id="jsupper" href="  JavaScript:alert(1)">js upper</a>
        <a id="mailto" href="mailto:a@b.test">mail</a>
        <a id="tel" href="tel:+100">tel</a>
        <a id="data" href="data:text/html,hi">data</a>
        <a id="ftp" href="ftp://example.test/f">ftp</a>
        <a id="nohref">no href</a>
        <a id="blank" href="/b" target="_blank">blank</a>
        <a id="named" href="/b" target="other">named</a>
        <a id="self" href="/b" target="_self">self</a>
        <a id="selfupper" href="/b" target="_SELF">self upper</a>
        <a id="top" href="/b" target="_top">top</a>
        <a id="parent" href="/b" target="_parent">parent</a>
        <a id="emptytarget" href="/b" target="">empty target</a>
        <a id="download" href="/file.pdf" download>download</a>
        <a id="onclick" href="/b" onclick="return false">inline handler</a>
        <a id="rolebutton" href="/b" role="button">role button</a>
        <a id="rolelink" href="/b" role="link">role link</a>
        <a id="popup" href="/menu" aria-haspopup="true">menu</a>
        <a id="expanded" href="/acc" aria-expanded="false">accordion</a>
        <a id="controls" href="/tab" aria-controls="panel">tab</a>
        <a id="toggle" href="/m" data-toggle="dropdown">bs3</a>
        <a id="bstoggle" href="/m" data-bs-toggle="modal">bs5</a>
        <svg><a id="svg" href="/svg-target"><text>svg</text></a></svg>
        <a id="propclick" href="/prop">property handler</a>
        <script>document.getElementById('propclick').onclick = () => {};</script>
        <div id="notalink" href="/x">div</div>
    </body>`,
    // <base href> relative to the document: every relative link follows it.
    '/dir/base-rel.html': `<!doctype html><head><base href="sub/"></head><body>
        <a id="rel" href="page">rel</a>
        <a id="root" href="/top">root</a>
        <a id="query" href="?q=1">query</a>
        <a id="empty" href="">empty</a>
    </body>`,
    // <base href> absolute, on another host: links resolve there.
    '/dir/base-abs.html': `<!doctype html><head><base href="https://cdn.example.test/root/"></head><body>
        <a id="rel" href="asset">rel</a>
        <a id="abs" href="{{ORIGIN}}/abs">absolute wins</a>
    </body>`,
    // Only the first <base href> counts.
    '/dir/base-two.html': `<!doctype html><head><base href="/first/"><base href="/second/"></head><body>
        <a id="rel" href="x">rel</a>
    </body>`,
    // A <base> with only a target sets the default target, not the URL.
    '/dir/base-target.html': `<!doctype html><head><base target="_blank"></head><body>
        <a id="inherits" href="/p">inherits _blank</a>
        <a id="own" href="/p" target="_self">own target wins</a>
        <a id="rel" href="p">still resolves against the document</a>
    </body>`,
    // The first <base target> counts, even when it is not the first <base>.
    '/dir/base-target-second.html': `<!doctype html><head><base href="/h/"><base target="named"><base target="_self"></head><body>
        <a id="inherits" href="p">inherits named, base href from the first</a>
    </body>`,
    // <base> added by script after load still governs what a click follows.
    '/dir/base-late.html': `<!doctype html><head></head><body>
        <a id="rel" href="late">rel</a>
        <script>const b = document.createElement('base'); b.href = '/late-base/'; document.head.appendChild(b);</script>
    </body>`,
};

const IDS: Record<string, string[]> = Object.fromEntries(
    Object.entries(PAGES).map(([p, html]) => [p, [...html.matchAll(/id="([^"]+)"/g)].map((m) => `#${m[1]}`)]),
);

interface RunResult {
    origin: string;
    byPage: Record<string, Record<string, { anchor: AnchorSnapshot | null; ok: boolean }>>;
}

function runInChrome(): RunResult {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sasori-chrome-'));
    try {
        const input = path.join(dir, 'input.json');
        fs.writeFileSync(input, JSON.stringify({
            fn: snapshotActionNodes.toString(),
            pages: PAGES,
            runs: Object.keys(PAGES).map((p) => ({ path: p, args: IDS[p] })),
        }));
        const child = spawnSync(process.execPath, [path.join(__dirname, 'realChrome', 'runInChrome.mjs'), input], {
            encoding: 'utf8',
            timeout: 90_000,
        });
        if (child.status !== 0) {
            throw new Error(`runInChrome failed (${child.status}): ${child.stderr || child.error}`);
        }
        const out = JSON.parse(child.stdout) as { origin: string; results: any[][] };
        const byPage: RunResult['byPage'] = {};
        Object.keys(PAGES).forEach((p, i) => {
            byPage[p] = {};
            for (const snap of out.results[i] ?? []) {
                byPage[p]![String(snap.cssPath).slice(1)] = { anchor: snap.ok ? snap.anchor : null, ok: snap.ok };
            }
        });
        return { origin: out.origin, byPage };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

realBrowser('link destinations in real Chrome (SCAN-258)', () => {
    let run: RunResult;
    let O: string;
    beforeAll(() => {
        run = runInChrome();
        O = run.origin;
    }, 120_000);

    /** The snapshot of link `id` on `page`. */
    const anchor = (page: string, id: string): AnchorSnapshot | null => {
        const entry = run.byPage[page]?.[id];
        if (!entry) throw new Error(`no result for ${page} #${id}`);
        return entry.anchor;
    };
    /** Where link `id` leads if it may be skipped, else null. */
    const dest = (page: string, id: string): string | null => {
        const a = anchor(page, id);
        return a ? skippableLinkDestination(a) : null;
    };
    const P = '/dir/plain.html';

    describe('resolving the URL without a <base>', () => {
        it.each([
            ['rel', '/dir/b/c'],
            ['root', '/top'],
            ['dots', '/up/y'],
            ['dot', '/dir/same'],
            ['query', '/dir/plain.html?q=1&r=2'],
            ['emptyq', '/a?'],
            ['empty', '/dir/plain.html'],
            ['spaces', '/spaced/path'],
            ['newline', '/newline'],
            ['unicode', '/caf%C3%A9/%C3%BC?x=%C3%A4'],
            ['encoded', '/caf%C3%A9'],
            ['upper', '/UPPER'],
            ['abs', '/abs'],
        ])('#%s leads to %s on this origin', (id, pathAndQuery) => {
            expect(dest(P, id)).toBe(O + pathAndQuery);
        });

        it('lowercases the scheme and host and drops a default port', () => {
            expect(dest(P, 'defport')).toBe('http://example.test/p');
        });

        it('gives a protocol-relative URL the page\'s scheme', () => {
            expect(dest(P, 'protorel')).toBe('http://example.test/proto');
        });

        it('keeps an empty query distinct from none', () => {
            expect(dest(P, 'emptyq')).not.toBe(`${O}/a`);
        });
    });

    describe('resolving the URL against <base href>', () => {
        it('follows a relative <base href>, itself resolved against the document', () => {
            expect(dest('/dir/base-rel.html', 'rel')).toBe(`${O}/dir/sub/page`);
            expect(dest('/dir/base-rel.html', 'root')).toBe(`${O}/top`);
            expect(dest('/dir/base-rel.html', 'query')).toBe(`${O}/dir/sub/?q=1`);
            expect(dest('/dir/base-rel.html', 'empty')).toBe(`${O}/dir/sub/`);
        });

        it('follows an absolute <base href> to another host, and an absolute link ignores it', () => {
            expect(dest('/dir/base-abs.html', 'rel')).toBe('https://cdn.example.test/root/asset');
            expect(dest('/dir/base-abs.html', 'abs')).toBe(`${O}/abs`);
        });

        it('uses only the first <base href>', () => {
            expect(dest('/dir/base-two.html', 'rel')).toBe(`${O}/first/x`);
        });

        it('sees a <base> added by script after load', () => {
            expect(dest('/dir/base-late.html', 'rel')).toBe(`${O}/late-base/late`);
        });
    });

    describe('the target a click opens', () => {
        it('never skips a link that opens a new window, including through <base target>', () => {
            expect(dest(P, 'blank')).toBeNull();
            expect(dest(P, 'named')).toBeNull();
            expect(anchor('/dir/base-target.html', 'inherits')?.target).toBe('_blank');
            expect(dest('/dir/base-target.html', 'inherits')).toBeNull();
        });

        it('lets a link\'s own target override <base target>', () => {
            expect(dest('/dir/base-target.html', 'own')).toBe(`${O}/p`);
        });

        it('does not treat <base target> as a base URL', () => {
            // Without a <base href>, the document URL is the base.
            expect(anchor('/dir/base-target.html', 'rel')?.href).toBe(`${O}/dir/p`);
        });

        it('takes the first <base target> and the first <base href> independently', () => {
            const a = anchor('/dir/base-target-second.html', 'inherits');
            expect(a?.target).toBe('named');
            expect(a?.href).toBe(`${O}/h/p`);
            expect(dest('/dir/base-target-second.html', 'inherits')).toBeNull();
        });

        it.each(['self', 'selfupper', 'top', 'parent', 'emptytarget'])('skips a same-window target (#%s)', (id) => {
            expect(dest(P, id)).toBe(`${O}/b`);
        });
    });

    describe('links that are always clicked', () => {
        it.each([
            ['hash', 'href="#"'],
            ['frag', 'a same-page fragment'],
            ['otherfrag', 'another page with a fragment'],
            ['js', 'javascript:'],
            ['jsupper', 'JavaScript: with spaces'],
            ['mailto', 'mailto:'],
            ['tel', 'tel:'],
            ['data', 'data:'],
            ['ftp', 'ftp:'],
            ['download', 'a download'],
            ['onclick', 'an inline onclick'],
            ['rolebutton', 'role="button"'],
            ['popup', 'aria-haspopup'],
            ['expanded', 'aria-expanded'],
            ['controls', 'aria-controls'],
            ['toggle', 'data-toggle'],
            ['bstoggle', 'data-bs-toggle'],
        ])('#%s (%s)', (id) => {
            expect(anchor(P, id)).not.toBeNull();
            expect(dest(P, id)).toBeNull();
        });

        it('reads an href="#" as a URL ending in #, though its hash is empty', () => {
            expect(anchor(P, 'hash')?.href).toBe(`${O}/dir/plain.html#`);
        });

        it('has no anchor for an <a> without href, an SVG <a>, or a non-<a>', () => {
            expect(anchor(P, 'nohref')).toBeNull();
            expect(anchor(P, 'svg')).toBeNull();
            expect(anchor(P, 'notalink')).toBeNull();
        });
    });

    it('skips role="link" and a handler set as a property (what React does to every link)', () => {
        expect(dest(P, 'rolelink')).toBe(`${O}/b`);
        expect(dest(P, 'propclick')).toBe(`${O}/prop`);
    });
});
