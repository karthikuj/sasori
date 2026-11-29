import { InventoryRobotsBlock } from '../types/inventory';
import { RobotsRule, matchRobotsRule } from './seedDiscovery';

/**
 * Decides whether a URL is inside the crawl's scope.
 *
 * Scope lives on the request-interception path, so this runs for every single
 * HTTP transaction every browser instance makes — it is one of the few pieces of
 * the crawler where a constant factor is worth caring about.
 *
 * It holds *references* to the caller's pattern arrays rather than copies. That
 * is deliberate and load-bearing: while authentication is in progress the
 * interceptor widens the include list with whatever host the login flow reaches,
 * because an SSO redirect legitimately changes the scope of a crawl mid-flight.
 * A snapshot taken at construction would silently ignore that.
 */
export class ScopeMatcher {
    /**
     * Compiled patterns, memoized by source string.
     *
     * Compiling inside the loop meant re-parsing the same handful of regexes
     * tens of thousands of times per crawl (SCAN-87). Keying the cache on the
     * pattern source rather than on array position is what lets the arrays stay
     * mutable without the cache ever going stale against them.
     */
    private readonly compiled = new Map<string, RegExp>();

    /**
     * @param includeRegexes - Live array of in-scope patterns.
     * @param excludeRegexes - Live array of out-of-scope patterns.
     */
    constructor(
        private readonly includeRegexes: string[],
        private readonly excludeRegexes: string[],
    ) { }

    /**
     * robots.txt rules, by origin (SCAN-229). Empty unless `respectRobots`.
     *
     * Folded into {@link matches} rather than checked separately so there is
     * one answer to "may the crawl visit this URL?": a disallowed URL is
     * treated exactly like any other out-of-scope URL, in navigation and in
     * request interception alike.
     */
    private readonly robotsRulesByOrigin = new Map<string, RobotsRule[]>();

    /**
     * Paths each `Disallow` rule has refused, keyed by origin and rule (SCAN-260).
     *
     * A rule that silently removes a whole area (`Disallow: /seller/`) is the
     * one thing an operator must hear about: on Akasuna it hid every seller,
     * account and API page while the crawl reported success.
     *
     * Counted by distinct **path**, without the query string, for the same
     * reason the inventory identifies an endpoint that way: the count should
     * mean pages lost. Counting full URLs turned three Next.js pages into 164,
     * one per random `?_rsc=` cache-buster. Not requests either, because one
     * page is checked many times (navigation, request interception, action
     * discovery). Capped per rule so a rule blocking an unbounded path space
     * cannot grow memory without limit; past the cap a repeat cannot be told
     * from a new path, so the count becomes an upper bound.
     */
    private readonly robotsBlocks = new Map<string, { origin: string; rule: string; urls: Set<string>; overflow: number }>();

    /** Distinct URLs remembered per rule before only counting. */
    private static readonly MAX_BLOCKED_URLS_PER_RULE = 1000;

    /**
     * Called the first time each rule blocks a URL, so the crawler can say so
     * once instead of once per request.
     */
    onFirstRobotsBlock: ((origin: string, rule: string, url: string) => void) | null = null;

    /**
     * Installs robots.txt rules for an origin, replacing any installed before.
     * A rule applies only to the origin whose robots.txt declared it, which is
     * what robots.txt means.
     * @param origin - Origin the robots.txt was served from.
     * @param rules - Compiled rules; an empty list removes the origin's rules.
     */
    setRobotsRules(origin: string, rules: RobotsRule[]): void {
        const key = new URL(origin).origin;
        if (rules.length === 0) {
            this.robotsRulesByOrigin.delete(key);
        } else {
            this.robotsRulesByOrigin.set(key, rules);
        }
    }

    /**
     * Whether robots.txt rules installed for the URL's origin forbid it. A
     * refusal is recorded against the rule that made it.
     */
    private isRobotsDisallowed(url: string): boolean {
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return false;
        }
        const rules = this.robotsRulesByOrigin.get(parsed.origin);
        if (rules === undefined) {
            return false;
        }
        const rule = matchRobotsRule(rules, parsed.pathname + parsed.search);
        if (!rule || rule.allow) {
            return false;
        }
        this.recordRobotsBlock(parsed.origin, rule.path, parsed.origin + parsed.pathname);
        return true;
    }

    /**
     * @param origin - Origin whose rule refused it.
     * @param rule - The rule's path as written.
     * @param path - Origin plus path of the refused URL, without the query.
     */
    private recordRobotsBlock(origin: string, rule: string, path: string): void {
        const key = `${origin} ${rule}`;
        let entry = this.robotsBlocks.get(key);
        if (!entry) {
            entry = { origin, rule, urls: new Set(), overflow: 0 };
            this.robotsBlocks.set(key, entry);
            this.onFirstRobotsBlock?.(origin, rule, path);
        }
        if (entry.urls.has(path)) {
            return;
        }
        if (entry.urls.size < ScopeMatcher.MAX_BLOCKED_URLS_PER_RULE) {
            entry.urls.add(path);
        } else {
            entry.overflow += 1;
        }
    }

    /**
     * Every rule that blocked something, sorted by origin then rule, with the
     * number of distinct paths it refused and a few examples. Empty when
     * robots.txt rules are not installed or blocked nothing.
     * @return The report, ready for the inventory.
     */
    robotsBlockReport(): InventoryRobotsBlock[] {
        return [...this.robotsBlocks.values()]
            .map((e) => ({
                origin: e.origin,
                rule: e.rule,
                urls: e.urls.size + e.overflow,
                examples: [...e.urls].sort().slice(0, 5),
            }))
            .sort((a, b) => (a.origin === b.origin ? cmp(a.rule, b.rule) : cmp(a.origin, b.origin)));
    }

    /**
     * Whether the URL is in scope. Excludes are applied before includes.
     * @param url - URL to test.
     * @return True when the crawl may visit the URL.
     */
    matches(url: string): boolean {
        for (const pattern of this.excludeRegexes) {
            if (this.compile(pattern).test(url)) {
                return false;
            }
        }

        // Empty unless `respectRobots` fed rules in, so the default path pays
        // one size check per request and nothing more.
        if (this.robotsRulesByOrigin.size > 0 && this.isRobotsDisallowed(url)) {
            return false;
        }

        for (const pattern of this.includeRegexes) {
            if (this.compile(pattern).test(url)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Widens the include list to cover the URL's host, if it is not already.
     *
     * Called only while authentication is running: a login flow that redirects
     * to an identity provider is on a host the operator never listed, and
     * refusing it would break the crawl before it started.
     *
     * @param url - URL whose host should be brought into scope.
     */
    widenToHost(url: string): void {
        const authority = new URL(url).host;
        const pattern = `https?://${authority}(?:/.*|)`;
        if (!this.includeRegexes.includes(pattern)) {
            this.includeRegexes.push(pattern);
        }
    }

    /**
     * Returns the compiled form of a pattern, compiling it at most once.
     *
     * `test` rather than `String.prototype.match` at the call sites: the result
     * is only ever used as a boolean, and `match` allocates a result array on
     * every hit. None of these patterns carry the `g` flag — they are compiled
     * without flags — so `test` is stateless here and safe to reuse.
     *
     * @param pattern - Regular expression source from the crawler config.
     * @return The compiled expression.
     */
    private compile(pattern: string): RegExp {
        let compiled = this.compiled.get(pattern);
        if (!compiled) {
            compiled = new RegExp(pattern);
            this.compiled.set(pattern, compiled);
        }
        return compiled;
    }
}

export default ScopeMatcher;

/** Locale-independent string comparison, so the report's order cannot vary by host. */
function cmp(a: string, b: string): number {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}
