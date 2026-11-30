/**
 * Runs a page-side function in real headless Chrome against fixture pages, for
 * tests whose answer depends on the browser itself (URL resolution, <base>).
 *
 * Jest cannot load Puppeteer (an ES module), so a test spawns this script:
 *   node runInChrome.mjs <input.json>
 * input: { fn: "<function source>", pages: { "/path": "<html>" },
 *          runs: [{ path: "/path", args: <json> }] }
 * "{{ORIGIN}}" and "{{HOST}}" in a page become the fixture server's origin and host:port.
 * Prints { origin, results: [<fn result per run>] } as JSON on stdout.
 */
import fs from 'node:fs';
import http from 'node:http';
import puppeteer from 'puppeteer';

const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
let origin = '';
const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const html = input.pages[path];
    if (html === undefined) {
        res.writeHead(404).end();
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html.replaceAll('{{ORIGIN}}', origin).replaceAll('{{HOST}}', origin.replace('http://', '')));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;

const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
try {
    const page = await browser.newPage();
    const results = [];
    for (const run of input.runs) {
        await page.goto(origin + run.path, { waitUntil: 'load' });
        results.push(await page.evaluate(`(${input.fn})(${JSON.stringify(run.args)})`));
    }
    process.stdout.write(JSON.stringify({ origin, results }));
} finally {
    await browser.close();
    server.close();
}
