import { isVirtual } from '../../virtual-id.js';
import { MAX_UPLOAD_BYTES } from '../../upload-limits.js';
import { SIDEBAR_METHODS, sidebarMethodNameOf } from './methods.js';
/** better-sidebar's own JSON body bound (lib/index.js:863
 * `MAX_BODY_BYTES = 1 << 20`) — the adapter forwards at most what the
 * backend would accept anyway. */
const SIDEBAR_MAX_BODY_BYTES = 1024 * 1024;
/** 0.30.0: a `sidechat.prompt` carrying images reads its body under
 * `sidechatPromptBodyLimit` (lib/index.js:7004) — 1 MiB of metadata plus the
 * base64 of at most SIDECHAT_MAX_MESSAGE_IMAGE_BYTES = 20 MiB of images and
 * 4 bytes per image (≤ 8). Every other method keeps the plugin's own 1 MiB
 * (`readJsonBody`'s default), so the route cap only has to admit this one
 * ceiling; the backend still enforces the per-method limit itself. */
const SIDEBAR_IMAGE_PROMPT_MAX_BODY_BYTES = SIDEBAR_MAX_BODY_BYTES + 4 * Math.ceil((20 * 1024 * 1024) / 3) + 4 * 8;
const apiMethodOf = (pathname) => sidebarMethodNameOf(pathname) ?? '';
export const dshBetterSidebarAdapter = {
    plugin: 'dsh-better-sidebar',
    versions: ['0.25.0', '0.26.0', '0.26.1', '0.28.0-alpha.0', '0.28.0', '0.28.1', '0.28.2', '0.30.0', '0.30.1', '0.33.0'],
    surfaces: {
        d383e5af5b95e456: 'the 0.25.0 generation',
        '96465143373a31a7': 'the 0.26.0 generation (0.26.1 identical)',
        '6ed29a896101e681': 'the 0.28.0 generation (0.28.0-alpha.0 identical)',
        '65a0acaeb56f87d9': 'the 0.28.1 generation (0.28.2 identical)',
        '394de9f588d37092': 'the 0.30.0 generation',
    },
    routes: [
        {
            path: '/sidebar/api',
            match: 'prefix',
            methods: ['POST'],
            maxBody: SIDEBAR_IMAGE_PROMPT_MAX_BODY_BYTES,
            locator: { in: 'json-body', fields: ['sessionId', 'rootSessionId', 'childId'] },
            deny: ({ pathname, currentSessionId }) => {
                const name = apiMethodOf(pathname);
                if (name === '')
                    return undefined;
                if (name === 'open.external' && currentSessionId !== undefined && isVirtual(currentSessionId)) {
                    return 'remote-open-unsupported';
                }
                return undefined;
            },
        },
        { path: '/sidebar/file', match: 'exact', methods: ['GET'], locator: { in: 'query', name: 'sessionId' } },
        // 0.30.0: a saved side-chat image (lib/index.js:9869-9896) — the child
        // session id rides the query; the answer is raw image bytes with no ids.
        { path: '/sidebar/sidechat-image', match: 'exact', methods: ['GET'], locator: { in: 'query', name: 'childId' } },
        { path: '/sidebar/archive', match: 'exact', methods: ['GET'], locator: { in: 'query', name: 'sessionId' } },
        { path: '/sidebar/upload', match: 'exact', methods: ['POST'], maxBody: MAX_UPLOAD_BYTES, locator: { in: 'query', name: 'sessionId' } },
        // WRITE_BODY_GUARD_BYTES = 8 MiB (lib/index.js:6854); the adapter takes
        // 10 MiB — headroom over the plugin's own guard, under the relay's
        // 500 MiB upload budget.
        { path: '/sidebar/write', match: 'exact', methods: ['POST'], maxBody: 10 * 1024 * 1024, locator: { in: 'query', name: 'sessionId' } },
        { path: '/sidebar/html', match: 'prefix', methods: ['GET'], locator: { in: 'path-segment', index: 0 } },
        { path: '/sidebar/bundle', match: 'prefix', methods: ['GET'], locator: { in: 'query', name: 'sessionId' }, local: true },
        // The two WebSockets (PB-13, both `registerUpgrade` EXACT registrations
        // in lib/index.js:7066-7091): the agent-opens push feed and the
        // file-tree watch. Both carry the session id in the query; both ride
        // PB-10's byte tunnel untouched — neither side parses frames, and the
        // messages need no rewriting (agent-opens pushes carry the server-real
        // sessionId but the browser never reads it — client.js:23618-23640
        // uses its own connect-time id for the scope; fs-watch frames carry
        // file paths, not session ids).
        { path: '/sidebar/ws/agent-opens', match: 'exact', methods: ['GET'], upgrade: true, locator: { in: 'query', name: 'sessionId' } },
        { path: '/sidebar/ws/fs-watch', match: 'exact', methods: ['GET'], upgrade: true, locator: { in: 'query', name: 'sessionId' } },
        // The side-chat push feed (PB-26b; lib/index.js's third registerUpgrade):
        // the upgrade URL carries NO query — the browser's first frame after the
        // handshake is `{"op":"watch","threadIds":[...]}` and the plugin pushes
        // `{"threadId":"..."}` per event. The json-body locator rides the FRAME
        // gate: the client half classifies and rewrites every watch frame (an
        // empty list — unsubscribe-all — crosses untouched), the server's send
        // gate share-checks each frame before the plugin sees it, and the
        // client.response hook below virtualizes the pushed threadId so the
        // browser's `wantedRef.includes(frame.threadId)` comparison fires.
        { path: '/sidebar/ws/sidechat', match: 'exact', methods: ['GET'], upgrade: true, locator: { in: 'json-body', fields: ['threadIds'] } },
    ],
    client: {
        request: (ctx) => {
            const name = apiMethodOf(ctx.pathname);
            if (name === 'open.external')
                return { allow: false, reason: 'remote-open-unsupported' };
            if (name !== '' && SIDEBAR_METHODS[name] === undefined)
                return { allow: false, reason: 'adapter-method-unknown' };
            return { allow: true };
        },
        response: (ctx) => {
            // PB-26b: the sidechat ws PUSH frames name their thread on the TOP
            // level — `{"threadId":"<real id>"}`. The browser compares
            // `wantedRef.current.includes(frame.threadId)` against the VIRTUAL ids
            // it watched, so a real id here would silently miss every push; the
            // virtualized form rides in its place. A frame with no usable tid (a
            // non-object, or an id that is already virtual) crosses untouched.
            if (ctx.pathname === '/sidebar/ws/sidechat') {
                if (ctx.body !== null && typeof ctx.body === 'object' && !Array.isArray(ctx.body)) {
                    const record = ctx.body;
                    const tid = record.threadId;
                    if (typeof tid === 'string' && tid !== '' && !ctx.isVirtual(tid)) {
                        return { ...record, threadId: ctx.virtualize(tid) };
                    }
                }
                return ctx.body;
            }
            const name = apiMethodOf(ctx.pathname);
            if (name === '')
                return ctx.body;
            const spec = SIDEBAR_METHODS[name];
            if (spec === undefined || spec.rewrite === undefined)
                return ctx.body;
            return spec.rewrite(ctx.body, ctx);
        },
    },
    server: {
        request: (ctx) => {
            if (ctx.pathname === '/sidebar/file' || ctx.pathname === '/sidebar/upload' || ctx.pathname === '/sidebar/write') {
                if (ctx.query.get('cwd') !== null) {
                    const stripped = new URLSearchParams(ctx.query);
                    stripped.delete('cwd');
                    return { allow: true, query: stripped };
                }
                return { allow: true };
            }
            if (ctx.route.path === '/sidebar/api' && ctx.body !== null && typeof ctx.body === 'object' && !Array.isArray(ctx.body)) {
                const record = ctx.body;
                // 0.28.0-alpha.0: a primed `changes.ops` asks with `wait: true` and the
                // backend parks it up to 25 s — longer than the relay's 15 s header
                // wait, so every bridged long-poll would die as request-timeout. The
                // client polls on a fixed 2.5 s interval with an in-flight guard
                // either way, so dropping `wait` degrades a remote session to the
                // 0.26 cadence (same precedent as the unbridged ws/sidechat push).
                const stripWait = apiMethodOf(ctx.pathname) === 'changes.ops' && 'wait' in record;
                if ('cwd' in record || stripWait) {
                    const stripped = { ...record };
                    delete stripped.cwd;
                    if (stripWait)
                        delete stripped.wait;
                    return { allow: true, body: stripped };
                }
            }
            return { allow: true };
        },
    },
};
//# sourceMappingURL=index.js.map