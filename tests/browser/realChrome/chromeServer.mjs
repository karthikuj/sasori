/**
 * Starts headless Chrome and a fixture HTTP server for tests that drive Chrome
 * over the DevTools protocol themselves (Jest cannot load Puppeteer, an ES
 * module, so tests use Node's WebSocket instead).
 *
 *   node chromeServer.mjs <pages.json>
 *
 * pages.json maps a path to HTML. Prints one JSON line,
 * { "browserWs": "...", "origin": "http://127.0.0.1:PORT" }, then runs until
 * its stdin closes, and then closes Chrome and the server.
 */
import fs from 'node:fs';
import http from 'node:http';
import puppeteer from 'puppeteer';

const pages = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const server = http.createServer((req, res) => {
    const html = pages[new URL(req.url, 'http://x').pathname];
    if (html === undefined) {
        res.writeHead(404).end();
        return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
process.stdout.write(JSON.stringify({
    browserWs: browser.wsEndpoint(),
    origin: `http://127.0.0.1:${server.address().port}`,
}) + '\n');

const shutdown = async () => {
    await browser.close().catch(() => undefined);
    server.close();
    process.exit(0);
};
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.stdin.resume();
