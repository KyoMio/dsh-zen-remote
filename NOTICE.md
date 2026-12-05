# Third-Party Notices

`dsh-zen-remote` partially uses and extends code from the MIT-licensed upstream projects listed below. Newer subsystems, including the v2.0+ phone navigation stack, peer virtual networking, end-to-end encrypted relay protocol, plugin bridge, and `gateway-server/`, were written independently.

## Upstream Attributions (Partial Use)

### `dsh-web-mobile`

- Repository: https://github.com/mexiaosqwq/dsh-web-mobile
- License: MIT
- Copyright (c) 2026 mexiaosqwq
- Partial use in: tablet drawer and navigation components (`src/client/MobileNavOverlay.tsx`, `src/client/MobileNavToggle.tsx`, `src/client/MobileDrawerFooter.tsx`), base/layout/compatibility stylesheets (`src/client/styles/base.css.ts`, `src/client/styles/layout.css.ts`, `src/client/styles/compat.css.ts`, `src/client/styles/misc.css.ts`), `src/client/effects/aionui-compat.ts`, and `scripts/build-client.mjs`.

### `dsh-mobile-pwa`

- Repository: https://github.com/zylzyqzz/dsh-mobile-pwa
- License: MIT
- Copyright (c) 2026 dsh-mobile-pwa contributors
- Partial use in: PWA shell and assets (`pwa/sw.js`, `pwa/inject.js`, `pwa/touch-gestures.js`, `pwa/manifest.json`, `pwa/offline.html`, `pwa/app.css`), `lan-gate.mjs`, and PWA static serving and HTML injection in `lib/lan-gate-server.cjs`.

### `dsh-mobile-gate`

- Repository: https://github.com/Bernardxu123/dsh-mobile-gate
- License: MIT
- Copyright (c) 2026 Bernardxu123
- Partial use in: core HTTP and WebSocket proxy forwarding and helper routines inherited into `lib/lan-gate-server.cjs` via `dsh-mobile-pwa`.

---

## MIT License Permission Notice

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
