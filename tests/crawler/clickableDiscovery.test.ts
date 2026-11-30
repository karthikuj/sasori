/**
 * `[click]` discovery's CDP side, against a fake session (SCAN-256).
 *
 * What a real browser does with listeners, marks and paths is checked in
 * `tests/browser/clickableDiscovery.chrome.test.ts`. These pin the protocol:
 * a fixed number of calls whatever the page size, which nodes get marked, and
 * that marks are always cleaned up.
 */

import {
    ACTIVATION_EVENTS,
    CLICKABLE_ATTR,
    DELEGATION_ROOT_MIN_TYPES,
    findClickableNodes,
    LISTENER_ATTR,
    selectListenerNodes,
} from '../../src/crawler/clickableDiscovery';

const DOC = 1;

describe('selectListenerNodes', () => {
    const l = (backendNodeId: number, ...types: string[]) => types.map((type) => ({ type, backendNodeId }));

    it('keeps nodes listening for any activation event, in first-seen order', () => {
        const listeners = [
            ...l(30, 'pointerdown'),
            ...l(10, 'click'),
            ...l(20, 'mousedown', 'keydown'),
            ...l(40, 'mouseup'),
            ...l(50, 'pointerup'),
        ];
        expect(selectListenerNodes(listeners, 'click', DOC)).toEqual([30, 10, 20, 40, 50]);
        expect([...ACTIVATION_EVENTS].sort()).toEqual(['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']);
    });

    it('drops nodes with only non-activation listeners', () => {
        expect(selectListenerNodes([...l(10, 'scroll', 'keydown', 'mouseover')], 'click', DOC)).toEqual([]);
    });

    it('drops the document and delegation roots', () => {
        const many = Array.from({ length: DELEGATION_ROOT_MIN_TYPES }, (_, i) => (i === 0 ? 'click' : `t${i}`));
        const listeners = [...l(DOC, 'click'), ...l(10, ...many), ...l(11, ...many.slice(0, -1)), { type: 'click' }];
        expect(selectListenerNodes(listeners, 'click', DOC)).toEqual([11]);
    });

    it('matches only the named event for anything but click', () => {
        const listeners = [...l(10, 'click'), ...l(20, 'mouseover')];
        expect(selectListenerNodes(listeners, 'mouseover', DOC)).toEqual([20]);
    });
});

describe('findClickableNodes', () => {
    /**
     * A fake session and page. `listeners` is what the subtree query returns;
     * `covered` the node ids the covered selectors match; backend ids map to
     * node ids as id + 1000.
     */
    function fake(opts: {
        listeners: Array<{ type: string; backendNodeId: number }>;
        covered?: number[];
        marked?: number;
        listenerMarks?: number;
        paths?: string[];
        pathsThrow?: boolean;
    }) {
        const calls: string[] = [];
        const params: Record<string, any[]> = {};
        const client = {
            send: jest.fn(async (method: string, p: any = {}) => {
                calls.push(method);
                (params[method] ??= []).push(p);
                switch (method) {
                    case 'DOM.getDocument': return { root: { nodeId: 1, backendNodeId: DOC } };
                    case 'DOM.resolveNode': return { object: { objectId: 'doc' } };
                    case 'DOMDebugger.getEventListeners': return { listeners: opts.listeners };
                    case 'DOM.pushNodesByBackendIdsToFrontend': return { nodeIds: p.backendNodeIds.map((b: number) => b + 1000) };
                    case 'DOM.querySelectorAll': return { nodeIds: (opts.covered ?? []).map((b) => b + 1000) };
                    default: return {};
                }
            }),
        };
        const evaluated: Array<{ name: string; args: any }> = [];
        const page = {
            evaluate: jest.fn(async (fn: { name: string }, args: any) => {
                evaluated.push({ name: fn.name, args });
                if (fn.name === 'markClickables') {
                    return { listenerMarks: opts.listenerMarks ?? (params['DOM.setAttributeValue']?.length ?? 0), marked: opts.marked ?? 0 };
                }
                return 0;
            }),
            $$eval: jest.fn(async () => {
                if (opts.pathsThrow) throw new Error('boom');
                return opts.paths ?? [];
            }),
        };
        return { client, page, calls, params, evaluated };
    }

    const run = (f: ReturnType<typeof fake>, event = 'click', covered = ['a', 'button']) =>
        findClickableNodes(f.page as any, f.client as any, event, covered);

    it('makes the same number of calls whatever the page size', async () => {
        const small = fake({ listeners: [{ type: 'click', backendNodeId: 5 }], marked: 1, paths: ['DIV'] });
        const big = fake({
            listeners: Array.from({ length: 5000 }, (_, i) => ({ type: 'click', backendNodeId: 10 + i })),
            covered: Array.from({ length: 4999 }, (_, i) => 11 + i),
            marked: 1,
            paths: ['DIV'],
        });
        await run(small);
        await run(big);

        // getDocument, resolveNode, getEventListeners, releaseObjectGroup,
        // pushNodes, querySelectorAll, one setAttributeValue per uncovered node.
        expect(small.calls).toEqual(big.calls);
        expect(big.calls).toHaveLength(7);
        expect(big.params['DOM.setAttributeValue']).toEqual([{ nodeId: 1010, name: LISTENER_ATTR, value: '' }]);
    });

    it('marks only uncovered listener nodes, and returns DomPath\'s paths', async () => {
        const f = fake({
            listeners: [
                { type: 'click', backendNodeId: 10 },
                { type: 'mousedown', backendNodeId: 11 },
                { type: 'click', backendNodeId: 12 },
            ],
            covered: [12],
            marked: 2,
            paths: ['BODY > DIV', 'BODY > SPAN'],
        });
        const stats = jest.fn();
        const paths = await findClickableNodes(f.page as any, f.client as any, 'click', ['a', 'button'], stats);

        expect(paths).toEqual(['BODY > DIV', 'BODY > SPAN']);
        expect(f.params['DOM.setAttributeValue']!.map((p) => p.nodeId)).toEqual([1010, 1011]);
        expect(f.params['DOM.querySelectorAll']).toEqual([{ nodeId: 1, selector: 'a, button' }]);
        expect(f.page.$$eval).toHaveBeenCalledWith(`[${CLICKABLE_ATTR}]`, expect.any(Function));
        expect(f.evaluated[0]).toEqual({
            name: 'markClickables',
            args: { listenerAttr: LISTENER_ATTR, outAttr: CLICKABLE_ATTR, covered: 'a, button', lookalikes: true },
        });
        expect(stats).toHaveBeenCalledWith(expect.objectContaining({ listenerNodes: 3, covered: 1, marked: 2 }));
    });

    it('always clears the marks, even when computing paths fails', async () => {
        const f = fake({ listeners: [{ type: 'click', backendNodeId: 10 }], marked: 1, pathsThrow: true });
        await expect(run(f)).rejects.toThrow('boom');
        expect(f.evaluated.map((e) => e.name)).toEqual(['markClickables', 'clearMarks']);
        expect(f.evaluated[1]!.args).toEqual([LISTENER_ATTR, CLICKABLE_ATTR]);
    });

    it('removes through CDP the marks the page could not reach (shadow roots)', async () => {
        const f = fake({
            listeners: [{ type: 'click', backendNodeId: 10 }, { type: 'click', backendNodeId: 11 }],
            listenerMarks: 1,
            marked: 1,
            paths: ['DIV'],
        });
        await run(f);
        expect(f.params['DOM.removeAttribute']!.map((p) => p.nodeId)).toEqual([1010, 1011]);
    });

    it('still looks for lookalikes when no element has a listener', async () => {
        const f = fake({ listeners: [], marked: 1, paths: ['SPAN'] });
        expect(await run(f)).toEqual(['SPAN']);
        expect(f.calls).not.toContain('DOM.pushNodesByBackendIdsToFrontend');
        expect(f.evaluated[0]!.args.lookalikes).toBe(true);
    });

    it('does nothing in the page for another event with no listeners', async () => {
        const f = fake({ listeners: [{ type: 'click', backendNodeId: 10 }] });
        expect(await run(f, 'mouseover')).toEqual([]);
        expect(f.page.evaluate).not.toHaveBeenCalled();
    });

    it('skips the covered query when no other selector is configured', async () => {
        const f = fake({ listeners: [{ type: 'click', backendNodeId: 10 }], marked: 1, paths: ['DIV'] });
        await run(f, 'click', []);
        expect(f.calls).not.toContain('DOM.querySelectorAll');
        expect(f.evaluated[0]!.args.covered).toBe('');
    });

    it('ignores nodes that left the document between calls', async () => {
        const f = fake({ listeners: [{ type: 'click', backendNodeId: -1000 }], marked: 0 });
        await run(f);
        expect(f.params['DOM.setAttributeValue']).toBeUndefined();
    });
});
