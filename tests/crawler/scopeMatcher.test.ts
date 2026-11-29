/**
 * Unit tests for {@link ScopeMatcher}, extracted from `Crawler` in SCAN-90.
 *
 * Scope is the crawler's containment boundary: everything it decides "in" gets
 * requested against a real target. It used to be reachable only by constructing
 * a whole `Crawler`, so the auth-time widening — the one part with genuinely
 * surprising behaviour — had no direct coverage at all.
 */

import ScopeMatcher from '../../src/crawler/scopeMatcher';
import { compileRobotsRules } from '../../src/crawler/seedDiscovery';

describe('ScopeMatcher', () => {
    it('admits included URLs and rejects unlisted ones', () => {
        const scope = new ScopeMatcher(['https://example\\.com.*'], []);

        expect(scope.matches('https://example.com/page')).toBe(true);
        expect(scope.matches('https://elsewhere.com/page')).toBe(false);
    });

    it('applies excludes before includes', () => {
        const scope = new ScopeMatcher(['https://example\\.com.*'], ['.*/logout.*']);

        expect(scope.matches('https://example.com/account')).toBe(true);
        expect(scope.matches('https://example.com/logout')).toBe(false);
    });

    it('rejects everything when the include list is empty', () => {
        // Fail closed. An empty include list is not "allow all" — a crawler that
        // defaulted open would happily walk off the target and onto the internet.
        const scope = new ScopeMatcher([], []);
        expect(scope.matches('https://example.com/')).toBe(false);
    });

    describe('widenToHost', () => {
        it('brings the URL host into scope', () => {
            const includes = ['https://example\\.com.*'];
            const scope = new ScopeMatcher(includes, []);

            expect(scope.matches('https://sso.example.org/authorize')).toBe(false);
            scope.widenToHost('https://sso.example.org/authorize?client=1');
            expect(scope.matches('https://sso.example.org/authorize')).toBe(true);
        });

        it('widens over http and https for that host', () => {
            const scope = new ScopeMatcher([], []);
            scope.widenToHost('https://idp.test/login');

            expect(scope.matches('https://idp.test/login')).toBe(true);
            expect(scope.matches('http://idp.test/login')).toBe(true);
        });

        it('keeps the port, so a different port stays out of scope', () => {
            const scope = new ScopeMatcher([], []);
            scope.widenToHost('https://idp.test:8443/login');

            expect(scope.matches('https://idp.test:8443/login')).toBe(true);
            expect(scope.matches('https://idp.test/login')).toBe(false);
        });

        it('does not duplicate a pattern it has already added', () => {
            const includes: string[] = [];
            const scope = new ScopeMatcher(includes, []);

            scope.widenToHost('https://idp.test/a');
            scope.widenToHost('https://idp.test/b');

            expect(includes).toHaveLength(1);
        });

        it('mutates the callers array, because the crawler config is the source of truth', () => {
            // The interceptor widens scope on the live config object so the
            // change is visible to anything else reading it, and so it persists
            // for the rest of the crawl rather than only inside this matcher.
            const includes: string[] = [];
            const scope = new ScopeMatcher(includes, []);

            scope.widenToHost('https://idp.test/login');

            expect(includes).toEqual(['https?://idp.test(?:/.*|)']);
        });
    });

    it('sees patterns appended to the arrays after construction', () => {
        const includes = ['https://example\\.com.*'];
        const excludes: string[] = [];
        const scope = new ScopeMatcher(includes, excludes);

        includes.push('https://other\\.com.*');
        expect(scope.matches('https://other.com/x')).toBe(true);

        excludes.push('https://other\\.com/admin.*');
        expect(scope.matches('https://other.com/admin')).toBe(false);
    });

    it('compiles each pattern once no matter how many URLs it is asked about', () => {
        const scope = new ScopeMatcher(['https://example\\.com.*'], ['.*/logout.*']);

        const RealRegExp = global.RegExp;
        let constructed = 0;
        const spy = jest
            .spyOn(global, 'RegExp')
            .mockImplementation(function (this: unknown, ...args: unknown[]) {
                constructed++;
                return new (RealRegExp as any)(...args);
            } as any);

        for (let i = 0; i < 1000; i++) {
            scope.matches(`https://example.com/page/${i}`);
        }

        spy.mockRestore();
        expect(constructed).toBe(2);
    });
});

describe('ScopeMatcher — robots.txt rules (SCAN-229)', () => {
    const include = ['https://shop\\.test(?:/.*|)', 'https://api\\.shop\\.test(?:/.*|)'];

    it('changes nothing until rules are installed', () => {
        const scope = new ScopeMatcher(include, []);
        expect(scope.matches('https://shop.test/cart')).toBe(true);
    });

    it('refuses a disallowed path exactly like an excluded one', () => {
        const scope = new ScopeMatcher(include, []);
        scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/cart']));

        expect(scope.matches('https://shop.test/cart/checkout')).toBe(false);
        expect(scope.matches('https://shop.test/products')).toBe(true);
    });

    it('honours Allow precedence and the query string', () => {
        const scope = new ScopeMatcher(include, []);
        scope.setRobotsRules('https://shop.test', compileRobotsRules(['/cart/gift'], ['/cart', '/*?sort=']));

        expect(scope.matches('https://shop.test/cart/gift/card')).toBe(true);
        expect(scope.matches('https://shop.test/cart')).toBe(false);
        expect(scope.matches('https://shop.test/list?sort=price')).toBe(false);
        expect(scope.matches('https://shop.test/list?page=2')).toBe(true);
    });

    it('applies an origin\'s rules only to that origin', () => {
        const scope = new ScopeMatcher(include, []);
        scope.setRobotsRules('https://shop.test/robots.txt', compileRobotsRules([], ['/']));

        expect(scope.matches('https://shop.test/anything')).toBe(false);
        expect(scope.matches('https://api.shop.test/anything')).toBe(true);
        // Same host, different scheme: a different origin, so a different robots.txt.
        const both = new ScopeMatcher(['https?://shop\\.test(?:/.*|)'], []);
        both.setRobotsRules('https://shop.test', compileRobotsRules([], ['/']));
        expect(both.matches('http://shop.test/anything')).toBe(true);
    });

    it('never widens scope: an Allow cannot admit an unlisted or excluded URL', () => {
        const scope = new ScopeMatcher(include, ['.*/logout.*']);
        scope.setRobotsRules('https://shop.test', compileRobotsRules(['/'], []));

        expect(scope.matches('https://shop.test/logout')).toBe(false);
        expect(scope.matches('https://elsewhere.test/')).toBe(false);
    });

    it('replaces an origin\'s rules, and an empty list removes them', () => {
        const scope = new ScopeMatcher(include, []);
        scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/a']));
        scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/b']));
        expect(scope.matches('https://shop.test/a')).toBe(true);
        expect(scope.matches('https://shop.test/b')).toBe(false);

        scope.setRobotsRules('https://shop.test', []);
        expect(scope.matches('https://shop.test/b')).toBe(true);
    });

    it('does not throw on an unparseable URL', () => {
        const scope = new ScopeMatcher(['.*'], []);
        scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/']));
        expect(scope.matches('not a url')).toBe(true);
    });

    // SCAN-260: a Disallow rule that removes a whole area must be reported, not
    // silent. On Akasuna, `Disallow: /seller/` hid every seller page.
    describe('reporting what robots.txt blocked', () => {
        it('reports nothing when no rules are installed or nothing was blocked', () => {
            const scope = new ScopeMatcher(include, []);
            scope.matches('https://shop.test/seller/orders');
            expect(scope.robotsBlockReport()).toEqual([]);

            scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/seller/']));
            scope.matches('https://shop.test/products');
            expect(scope.robotsBlockReport()).toEqual([]);
        });

        it('counts each path once, ignoring the query string', () => {
            // Next.js adds a random ?_rsc= to every client-side navigation; counted
            // by URL, three pages became 164 on Akasuna.
            const scope = new ScopeMatcher(include, []);
            scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/account/']));

            scope.matches('https://shop.test/account/messages?_rsc=abc');
            scope.matches('https://shop.test/account/messages?_rsc=def');
            scope.matches('https://shop.test/account/messages');

            expect(scope.robotsBlockReport()).toEqual([
                { origin: 'https://shop.test', rule: '/account/', urls: 1, examples: ['https://shop.test/account/messages'] },
            ]);
        });

        it('counts distinct URLs per rule, however often each is checked', () => {
            const scope = new ScopeMatcher(include, []);
            scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/seller/', '/api/']));

            for (let i = 0; i < 3; i++) {
                scope.matches('https://shop.test/seller/orders');
            }
            scope.matches('https://shop.test/seller/payouts');
            scope.matches('https://shop.test/api/v1/cart');

            expect(scope.robotsBlockReport()).toEqual([
                { origin: 'https://shop.test', rule: '/api/', urls: 1, examples: ['https://shop.test/api/v1/cart'] },
                {
                    origin: 'https://shop.test',
                    rule: '/seller/',
                    urls: 2,
                    examples: ['https://shop.test/seller/orders', 'https://shop.test/seller/payouts'],
                },
            ]);
        });

        it('attributes a block to the rule that decided it, and never to an Allow', () => {
            const scope = new ScopeMatcher(include, []);
            scope.setRobotsRules('https://shop.test', compileRobotsRules(['/cart/gift'], ['/cart']));

            scope.matches('https://shop.test/cart/gift/card');
            scope.matches('https://shop.test/cart/checkout');

            expect(scope.robotsBlockReport()).toEqual([
                { origin: 'https://shop.test', rule: '/cart', urls: 1, examples: ['https://shop.test/cart/checkout'] },
            ]);
        });

        it('does not count a URL an exclude pattern already refused', () => {
            const scope = new ScopeMatcher(include, ['.*/logout.*']);
            scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/logout']));

            expect(scope.matches('https://shop.test/logout')).toBe(false);
            expect(scope.robotsBlockReport()).toEqual([]);
        });

        it('calls onFirstRobotsBlock once per rule', () => {
            const scope = new ScopeMatcher(include, []);
            scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/seller/', '/api/']));
            const first = jest.fn();
            scope.onFirstRobotsBlock = first;

            scope.matches('https://shop.test/seller/orders');
            scope.matches('https://shop.test/seller/payouts');
            scope.matches('https://shop.test/api/v1/cart');

            expect(first.mock.calls).toEqual([
                ['https://shop.test', '/seller/', 'https://shop.test/seller/orders'],
                ['https://shop.test', '/api/', 'https://shop.test/api/v1/cart'],
            ]);
        });

        it('keeps at most five examples, sorted', () => {
            const scope = new ScopeMatcher(include, []);
            scope.setRobotsRules('https://shop.test', compileRobotsRules([], ['/l/']));
            for (const slug of ['f', 'e', 'd', 'c', 'b', 'a', 'g']) {
                scope.matches(`https://shop.test/l/${slug}`);
            }
            const [block] = scope.robotsBlockReport();
            expect(block?.urls).toBe(7);
            expect(block?.examples).toEqual(['a', 'b', 'c', 'd', 'e'].map((x) => `https://shop.test/l/${x}`));
        });
    });
});
