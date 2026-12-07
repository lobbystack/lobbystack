# Serve lobbystack.com from the admin app

The admin app serves the marketing site on every hostname listed in `MARKETING_HOSTS`, and the dashboard on the host's other hostnames and on partners' domains. Any hostname outside those gets a 404, as [Which brand a hostname gets](../branding.md#which-brand-a-hostname-gets) describes. An image built without the marketing site serves the dashboard on the `MARKETING_HOSTS` hostnames instead. This guide explains how requests reach the marketing pages, how to run and check them, how Cloudflare caches them, and how to roll back a bad release.

## How a request reaches a marketing page

The proxy in `apps/admin/proxy.ts` hands requests for a marketing host to `apps/admin/src/marketing/proxy.ts`, which does the following:

- Redirects every other host in `MARKETING_HOSTS` to the first one, so `www.lobbystack.com` goes to `lobbystack.com`.
- Adds the trailing slash to page URLs with a 301, so URLs keep the form search engines already index.
- Sends a visitor whose language cookie or browser prefers French, Spanish or Serbian from an English page to the same page in that language with a 302. Crawlers always get the page they asked for.
- Rewrites the URL to the internal route under `app/(marketing)/site/[locale]`. `/fr/pricing/` renders `/site/fr/pricing`, and English pages render under `/site/en`.
- Sends the site's response headers and redirects, which `src/marketing/response-headers.ts` defines.

The dashboard host answers `/site/*` with a 404, so the marketing pages exist only on the marketing hosts.

Every marketing page is built ahead of time. After `next build`, `pnpm --filter @lobbystack/admin build` also runs these steps:

1. `scripts/marketing/snapshot.mjs` copies the built pages into `apps/admin/.marketing-dist` under their public URLs.
2. `scripts/marketing/sitemap.mjs` writes the sitemaps to `public/marketing-sitemaps`, which the proxy serves as `/sitemap-index.xml`, `/sitemap-site-0.xml` and `/sitemap-blog-0.xml`.
3. Pagefind indexes the snapshot into `public/pagefind` for the `/search/` page.
4. `scripts/marketing/indexnow.mjs` sends IndexNow the pages whose content differs from the live site. It does nothing unless `INDEXNOW_KEY` is set.

The root `pnpm build` then runs `scripts/verify-admin-prerender.ts`, which fails if a marketing page would render per request. The 404 page and the IndexNow key file are the only exceptions.

## Run the marketing site locally

`.env.example` sets `MARKETING_HOSTS=lobbystack.localhost,www.lobbystack.localhost`; copy that line to your `.env`. Start the admin and open `http://lobbystack.localhost:13000` for the marketing site, or `http://localhost:13000` for the dashboard:

```bash
pnpm dev:admin
```

Browsers resolve every `*.localhost` name to your machine, so no hosts file entry is needed. The sitemaps and the search index exist only after a production build. To try those, build the admin and prepare its standalone server from the repository root:

```bash
pnpm --filter @lobbystack/admin build
```

```bash
node scripts/prepare-admin-standalone.ts
```

Then start it from its directory:

```bash
cd apps/admin/.next/standalone/apps/admin
HOSTNAME=0.0.0.0 PORT=13099 MARKETING_HOSTS=lobbystack.localhost \
  node --env-file=../../../../../../.env server.js
```

Then open `http://lobbystack.localhost:13099`. Bind to `0.0.0.0` as production does. With `127.0.0.1`, Next.js treats the proxy's rewrites as requests to another server.

## Show signed-in visitors the dashboard

The pages are the same for every visitor, so the navbar renders Log in and Try for free. After the page loads, it asks `/api/marketing/session` on `NEXT_PUBLIC_APP_URL` whether the visitor is signed in. When they are, one Dashboard link replaces both, on the desktop bar and in the phone menu.

The dashboard's session cookie belongs to `app.lobbystack.com` alone, so the site can't read it. The browser still sends it with the site's request, because `lobbystack.com` and `app.lobbystack.com` are the same site and the cookie is `SameSite=Lax`. Keep the dashboard on a subdomain of the marketing domain, or the navbar always shows the signed-out links.

The endpoint answers `{ "signedIn": true }` or `{ "signedIn": false }`, and nothing else about the session. It lets only the origins in `MARKETING_HOSTS` read the answer: over `https`, or over `http` for a `.localhost` name. Any other origin gets a `403`.

Locally, `lobbystack.localhost` and `localhost` are two sites, so the browser leaves the cookie out and the navbar shows the signed-out links. `e2e/marketing-navbar.e2e.ts` lets the cookie cross to check the signed-in links.

## Run LobbyStack's chat widget on the site

Every page loads the LobbyStack business's website chat from `https://app.lobbystack.com/embed.js`. `src/marketing/lib/chat-widget.ts` holds its widget key, which works only on `https://lobbystack.com`. The layout renders the widget only when `NEXT_PUBLIC_LANDING_SITE_URL` is the production site, so staging and self-hosted builds leave it out.

The page adds the loader once it has loaded and the browser is idle, so the widget doesn't delay the page's own content. The bubble's labels follow the page's language. The site's policy in `security-headers.ts` lets the page load the loader, frame the chat and pass it the microphone.

To replace the key, create one in the LobbyStack business's **Website chat** settings with `https://lobbystack.com` as its website, and change the constant.

## Set the build arguments and variables

The marketing pages are built ahead of time, so the admin image needs their settings at build time. Only `MARKETING_HOSTS` and the runtime half of `INDEXNOW_KEY` are read while the server runs. Set them all in the admin's environment in Dokploy: [Release a commit to Dokploy](dokploy-release.md) builds the admin image with build arguments taken from there, and its list of build arguments must name the ones below.

| Name | When | Production value | Purpose |
| --- | --- | --- | --- |
| `MARKETING_SITE` | Build | `true` | Builds the marketing site into the image. `Dockerfile.admin` defaults to `false`, so self-hosted images leave out its pages, social cards and search index, about 380 MB. `pnpm build` includes it unless you set `false`. |
| `MARKETING_HOSTS` | Runtime | `lobbystack.com,www.lobbystack.com` | Hosts that get the marketing site. The first is canonical. Leave it unset to serve only the dashboard. An image built without the site ignores it and logs a warning. |
| `NEXT_PUBLIC_LANDING_SITE_URL` | Build | `https://lobbystack.com` | The site's origin. Any other origin makes `robots.txt` disallow crawling. |
| `NEXT_PUBLIC_APP_URL` | Build | `https://app.lobbystack.com` | Origin of the sign-up, log-in and Dashboard links, and of the navbar's session check. Unset falls back to the production dashboard. |
| `NEXT_PUBLIC_WEB_CALL_BUSINESS_SLUG` | Build | `lobbystack-mp35s9y1` | Business the hero demo call reaches. Keep it equal to the admin's `WEB_CALL_PUBLIC_BUSINESS_SLUG`. |
| `NEXT_PUBLIC_LIVE_CALL_ENDPOINT` | Build | Unset | Demo call endpoint. Unset uses `https://app.lobbystack.com/api/voice/live/session`. |
| `GOOGLE_SITE_VERIFICATION`, `BING_SITE_VERIFICATION` | Build | The current tokens | Search console verification meta tags. |
| `INDEXNOW_KEY` | Build and runtime | The current key | At build, submits changed pages. At runtime, serves the key file at `/<key>.txt`. Set it for production only. |
| `NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN`, `NEXT_PUBLIC_POSTHOG_HOST` | Build | The dashboard's values | Analytics after cookie consent, in the same project as the dashboard. |

The demo call leaves the marketing host for `app.lobbystack.com`, so the admin's `WEB_CALL_ALLOWED_ORIGINS` must keep listing `https://lobbystack.com` and `https://www.lobbystack.com`.

## Serve it with Docker Compose

`docker-compose.yml` passes `MARKETING_SITE`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_LIVE_CALL_ENDPOINT` and `NEXT_PUBLIC_WEB_CALL_BUSINESS_SLUG` to the admin's build, and `MARKETING_HOSTS` to the running server. Unset, they leave the marketing site out.

The default `docker/caddy/Caddyfile` serves plain HTTP for `APP_HOSTNAME` alone, so it doesn't route a marketing host. To serve the site over HTTPS:

1. Turn on HTTPS from Compose's Caddy, as [On a self-hosted Compose server](partner-domains.md#on-a-self-hosted-compose-server) describes. In `.env`, that means `COMPOSE_FILE=docker-compose.yml:docker-compose.tls.yml`, `HTTP_BIND_ADDRESS=0.0.0.0` and `CADDY_ON_DEMAND_TLS=true`.
2. Set `MARKETING_SITE=true`, and set `MARKETING_HOSTS` to the site's hostnames.
3. Set `NEXT_PUBLIC_LANDING_SITE_URL` to the site's origin, and `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_LIVE_CALL_ENDPOINT` and `NEXT_PUBLIC_WEB_CALL_BUSINESS_SLUG` to your own dashboard, as the [table above](#set-the-build-arguments-and-variables) describes. Left unset, the site's origin is `https://lobbystack.com`, and its canonical URLs and sitemaps name that site. A `.env` copied from `.env.example` sets `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_LIVE_CALL_ENDPOINT` to `http://localhost:13000`, and the build bakes them into the site's Log in and sign-up links and its demo call.
4. Add the site's origins, such as `https://example.com`, to `WEB_CALL_ALLOWED_ORIGINS`, so the demo call works from the site.
5. Point each marketing hostname at the server, and rebuild with `docker compose up -d --build`.

Caddy gets a certificate for a marketing host the first time someone visits it, because the admin approves the hosts in `MARKETING_HOSTS` at `/api/tls/ask`.

`.env.example` sets `MARKETING_HOSTS` to the `.localhost` names for `pnpm dev`. A Compose stack built without the site reads that value too, and the admin logs a warning once. Clear `MARKETING_HOSTS` in a Compose `.env` that doesn't serve the site.

## Check a build

Validate the snapshot. The validator checks the sitemaps, titles, descriptions, canonical URLs, hreflang links, headings, JSON-LD and internal links of every indexable page:

```bash
pnpm --filter @lobbystack/admin marketing:validate
```

## Cache pages at Cloudflare's edge

The server runs in Virginia. Without a cache, a visitor in Frankfurt waits on a round trip across the Atlantic for every page. A Cache Rule on the `lobbystack.com` zone lets Cloudflare answer from the data center nearest the visitor.

The proxy adds `Cloudflare-CDN-Cache-Control: max-age=300, stale-while-revalidate=86400` to every page, Markdown twin and generated file. Cloudflare reads that header and removes it before the response leaves its network. It treats a page as fresh for five minutes. After that, it serves the cached copy for up to a day while it fetches a new one in the background. Browsers still get `Cache-Control: public, max-age=0, must-revalidate`, so they check with Cloudflare on every visit.

Cloudflare keeps one copy of each URL, but two kinds of request can get a different response for the same URL. English pages send French, Spanish and Serbian visitors to their language, and `/` and `/fr/` answer `Accept: text/markdown` with Markdown. Next.js replaces the `Vary` header on page responses, so Cloudflare can't tell those responses apart by itself. The rule uses the cache only for requests that would get the same response as anyone else:

- Requests for paths under `/fr/`, `/es/` and `/sr/`.
- Requests for other paths that carry no `lobbystack.locale` cookie and whose `Accept-Language` header names no French, Spanish or Serbian.

Requests that accept `text/markdown` skip the cache on every path. The server answers each skipped request as it did before the rule.

### Create the Cache Rule

In the Cloudflare dashboard, open the `lobbystack.com` zone, go to **Caching > Cache Rules**, and create a rule with this expression:

```text
(http.host in {"lobbystack.com" "www.lobbystack.com"})
and not any(lower(http.request.headers["accept"][*])[*] contains "text/markdown")
and (
  starts_with(http.request.uri.path, "/fr/")
  or starts_with(http.request.uri.path, "/es/")
  or starts_with(http.request.uri.path, "/sr/")
  or (
    not http.cookie contains "lobbystack.locale="
    and not any(lower(http.request.headers["accept-language"][*])[*] contains "fr")
    and not any(lower(http.request.headers["accept-language"][*])[*] contains "es")
    and not any(lower(http.request.headers["accept-language"][*])[*] contains "sr")
  )
)
```

Give the rule these settings:

- **Cache eligibility:** Eligible for cache.
- **Edge TTL:** Use cache-control header if present, bypass cache if not.
- **Browser TTL:** Respect origin TTL. The zone's Browser Cache TTL of 4 hours otherwise replaces the pages' `max-age=0`, and a visitor who picks a language in the switcher keeps getting the old page from their browser.

On staging, list only `staging-www.lobbystack.com` in the first line of the expression.

### Purge the cache after each release

When a release changes the site's scripts, their file names change too. Until someone purges the cache, Cloudflare serves the old pages for about five minutes, and those pages ask for scripts the new server doesn't have. The release script purges the hosts in the admin's `MARKETING_HOSTS` once the new admin serves traffic, with the `CLOUDFLARE_CACHE_PURGE_TOKEN` that [Release a commit to Dokploy](dokploy-release.md#release-from-gitlab-ci) describes.

To purge by hand, use an API token with the **Zone > Cache Purge** permission for the `lobbystack.com` zone:

```bash
curl -X POST "https://api.cloudflare.com/client/v4/zones/0ca4e71d1814f06e45487e766cba2bca/purge_cache" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"hosts":["lobbystack.com","www.lobbystack.com"]}'
```

### Check the cache

Request a page twice. The second response shows `cf-cache-status: HIT`:

```bash
curl -sI https://lobbystack.com/pricing/ | grep -i cf-cache-status
```

A request that names French shows `DYNAMIC`, because it skipped the cache:

```bash
curl -sI -H "Accept-Language: fr" https://lobbystack.com/pricing/ | grep -i cf-cache-status
```

## Roll back a bad release

To undo a bad marketing release, release the previous admin image as [Roll back to the previous release](dokploy-release.md#roll-back-to-the-previous-release) describes. Then [purge the cache](#purge-the-cache-after-each-release) so Cloudflare stops serving the bad pages.
