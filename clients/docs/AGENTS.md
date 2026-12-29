# clients/docs: Agent Guidance

Applies to all code under `clients/docs/`. Subordinate to [`clients/AGENTS.md`](../AGENTS.md) and the root [`AGENTS.md`](../../AGENTS.md).

`@vellumai/docs` is the public docs site: an SSR Next.js app (standalone output) serving www.vellum.ai/docs. It is a member of the root bun workspace.

## URL rules: everything public lives under `/docs`

The proxy in front of this app only routes `/docs/*` to it. Every URL the app emits publicly MUST be `/docs`-prefixed:

- Pages are authored under `src/app/docs/` with no `basePath`.
- The search API is `/docs/api/search`, markdown mirrors are `/docs/<path>.md` (index: `/docs/index.md`), the agent index is `/docs/llms.txt`, the sitemap is `/docs/sitemap.xml`, and assets are served from `public/docs/`.
- Next's build assets are served under the prefix too: `assetPrefix: "/docs"` in `next.config.ts` plus the first `beforeFiles` rewrite (`/docs/_next/*` → `/_next/*`). Without both halves, stylesheets and scripts resolve to `/_next/*`, which never reach this app. `verify-parity.ts` asserts asset subresources load.
- The only exception is `/api/health`: health checks hit the container directly and bypass the proxy's path rules.
- Canonical URLs are absolute `https://www.vellum.ai<path>` via `createMetadata` (`src/lib/metadata.ts`). Never change a page's `path:` value: published URLs are stable, and native clients link the legal paths (`/docs/privacy-policy`, `/docs/vellum-terms-of-use`, `/docs/prohibited-use`) directly.
- Links to non-docs Vellum surfaces (signup, login, the assistant app) are cross-app: absolute URLs from `src/lib/routes.ts`.

## The `%5Fmd` folder encoding trick

The markdown mirror route lives at `src/app/docs/%5Fmd/[[...slug]]/route.ts` and serves `/docs/_md`. A folder literally named `_md` is private to the app router (underscore prefix) and would be excluded from routing; `%5F` is the URL-encoded `_`, which registers the public route. The filesystem walkers (sitemap route discovery, the markdown/search generators) treat `%5F`-encoded names as private the same as a literal underscore prefix, and the attribution proxy excludes the `/docs/_md` URL path. Do not "fix" the folder name.

## Authoring content

- One `page.tsx` per route. Each exports `metadata = createMetadata({...})` and renders a content component from `src/app/docs/_components/`.
- Assets go in `public/docs/` as WebP under 200 KB, with intrinsic `width`/`height` declared on `next/image` (all images are `unoptimized`, so declared dimensions are what prevents layout shift). OG images are PNG for scraper compatibility; `public/docs/og.png` is the default OG image via `createMetadata`.
- The sitemap, search index, markdown mirrors, and `llms.txt` all derive from the filesystem tree at build time; adding or moving a page needs no list updates. Redirect-only stub pages must be added to `REDIRECT_STUB_ROUTES` in `src/lib/discover-docs-routes.ts` so the sitemap skips them.
- `scripts/platform-route-snapshot.json` is the route-parity baseline; `bun scripts/verify-parity.ts <base-url>` checks the tree and a running instance against it.

### Embedding a how-to video

A page whose topic has a walkthrough video offers it as an alternative to reading, via `<DocsVideo>` (`_components/docs-video.tsx`) placed immediately after the page's lede and before the first `<section>`.

The card is a facade: it ships a self-hosted poster and swaps in the YouTube player only once someone presses play, so a page nobody watches costs no third-party script, no YouTube cookie, and no request to Google. Its markup is a real link to the watch URL that JavaScript upgrades in place, which is what carries the video into the Markdown mirrors, `llms.txt`, and the search index — an iframe leaves nothing behind in any of them.

Adding one:

1. Grab the poster. YouTube's frame is 1280x720; keep the declared dimensions in `src/lib/docs/videos.ts` in step if you ever source one elsewhere.

   ```bash
   curl -sfL "https://i.ytimg.com/vi/<VIDEO_ID>/maxresdefault.jpg" \
     | cwebp -q 78 -resize 1280 0 -o public/docs/video-<slug>.webp -- -
   ```

2. Add the entry to `DOCS_VIDEOS` in `src/lib/docs/videos.ts`. Title, description, runtime, and upload date feed both the card and its `VideoObject` structured data, so take the title and `lengthSeconds`/`uploadDate` from the watch page rather than retyping them.

3. Render `<DocsVideo video="<slug>" />` in the page's content component. Referencing the same slug from a second page is free and keeps one copy of the metadata.

`src/lib/docs/videos.test.ts` fails if an entry has no committed poster, so a forgotten step 1 does not reach a deploy.

Colors inside the card that sit on the poster (the play button) must avoid `bg-white` and `text-emerald-*`: `docs-theme.css` remaps both to theme surfaces inside `.docs-shell`, which is right for cards and wrong for chrome over a photograph that does not change with the theme.

## Generated artifacts

| Command                           | Output                                                                    |
| --------------------------------- | ------------------------------------------------------------------------- |
| `bun run docs:search:index`       | `public/docs/search-index.json`                                           |
| `bun run generate:agent-markdown` | `generated/md/**`, `generated/md/docs-index.json`, `public/docs/llms.txt` |

Both run automatically via `predev`/`prebuild`. Both drop decoration before converting: `<script>` (JSON-LD), `<iframe>`, anything `aria-hidden="true"`, and `alt=""` images, so structured-data payloads and arrow glyphs stay out of agent-facing prose. All outputs are gitignored. Next standalone output omits `public/` and `generated/`, so the Dockerfile copies both into the runtime image explicitly.

## Theme contract

- Dark mode is stamped on `<html>` as BOTH the `.dark` class (docs-theme.css selectors) and `data-theme="dark"` (design-library `tokens.css` custom variant). Any code that changes the theme must set both.
- Storage key precedence when reading: `device:theme` (the assistant SPA's key) first, then `vellum_theme` (the key shared with other apps on the same origin), then system preference. The `velvet` value counts as dark.
- The theme picker writes BOTH keys (`vellum_theme` and `device:theme`); the pre-hydration bootstrap in `src/app/layout.tsx` and `docs-theme-picker.tsx` implement the contract. The apps share the www.vellum.ai origin, so do not rename either key.

## Attribution contract (`src/proxy.ts`)

- The proxy emits one `page_view` JSON line to stdout per real page load. Log consumers parse the exact field names (`source`, `event`, `vid`, `path`, `referrer`, `timestamp`, `utm_*`, click IDs, `utm_resolution`). Do NOT change field names or the single-line JSON shape.
- The `vellum_vid` cookie is 90-day HttpOnly, `Domain=.vellum.ai` when the Host header ends with `vellum.ai`. Read the Host header directly; `nextUrl.hostname` returns the bind address behind a reverse proxy.
- Prefetch suppression (`Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`, `Purpose`/`Sec-Purpose`) is load-bearing: without it every landing emits a burst of phantom `page_view` lines. `skipMiddlewareUrlNormalize: true` in `next.config.ts` keeps those headers visible to the proxy; do not remove it.

## Content ownership: this tree is canonical

`src/app/docs/` is the only source of the public docs. Copy edits, new pages, and factual corrections land here directly.

- The root `AGENTS.md` "Generic Examples" rule applies (this repo is public): no real names in docs copy. Use that rule's placeholder personas, and keep one placeholder per person so a page reads as being about the same person throughout.
- Pages are authored against this app's import paths (`@/app/docs/`), `/docs`-prefixed WebP asset paths, and cross-app links absolutized to `https://www.vellum.ai/...`.

## Behavior to preserve

- Attribution referrer/click-id classification is strict: empty click-id params (e.g. a bare `?gclid=`) emit no paid attribution, referrer domains match at hostname boundaries (exact host or dot-suffix, never substring), and `copilot.bing.com` classifies as GEO.
- Search is lexical only. Extraction adds element-boundary spacing, indexes standalone headings unconditionally as their own chunks with level-aware scoping, and returns matched-term snippets.
- Tailwind has no class-keyed dark variant. The pre-hydration bootstrap stamps both `.dark` and `data-theme="dark"` on `<html>`; `dark:` utilities key off `data-theme` (the design-library `tokens.css` custom variant) while `docs-theme.css` selectors key off `.dark`.
- The mobile nav drawer is built around a shared `NavPanelShell` (`_components/nav-panel-shell.tsx`) with a ref-counted body-scroll lock (`_components/body-scroll-lock.ts`) and single-owner Cmd/Ctrl+K registration (`DocsSearch registerShortcut`). `docs-nav.tsx`, `releases-nav.tsx`, and `docs-nav-context.tsx` share that shell; edit nav item data inside it rather than adding per-drawer copies.
- Release anchor/month formatting is centralized in `src/lib/releases-server.ts` (`releaseAnchor`, `monthLabel`) and shared by `releases-content.tsx` and `releases-nav.tsx` so sidebar links always match article IDs.
- The TOC peek urchin, `_components/peek-character.tsx`, is **hand-maintained**: it inlines only the urchin body, curious eyes, and teal color, and suppresses all animation (including blink/twitch) under `prefers-reduced-motion: reduce`. The SVG path data and transform math must match `packages/avatar-catalog` and `assistant/src/avatar/svg-compositor.ts`; re-copy the urchin/curious/teal definitions when the catalog changes.
- The React compiler is off (`reactCompiler` unset). Turning it on requires `babel-plugin-react-compiler`.
- `/docs/releases` is the only `force-dynamic` route. It fetches the public releases API at request time (`revalidate: 60`, 10 s timeout, fail-soft to an empty list). `RELEASES_API_URL` overrides the base URL.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
