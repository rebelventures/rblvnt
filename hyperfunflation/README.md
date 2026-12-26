# Hyperfunflation™ Coming-Soon Landing Page

Responsive coming-soon landing page for **Hyperfunflation™ Studio**, built from the approved **Dark Trevor** desktop blueprint and Google Drive source manifest (Lab Notes ticket `#236` / Method `#259`/`#260`).

## Structure

All site paths are strictly relative (`./styles.css`, `./app.js`, `./assets/...`), so this directory works identically either:

1. **Existing site subpath (`rebelventures/rblvnt`)**: Served at `https://rblvnt.com/hyperfunflation/` under the existing `rblvnt.com` origin (keeping `rebelventures/rblvnt`'s root `CNAME` = `rblvnt.com` completely intact).
2. **Dedicated GitHub Pages origin (`hyperfunflation.com`)**: Published directly as the root of a separate dedicated GitHub Pages repository (e.g., `rebelventures/hyperfunflation`) with its own `CNAME` (`hyperfunflation.com`), completely isolated from `rebelventures/rblvnt`.

Files:
- `index.html` — Semantic, accessible, SEO-ready HTML5 page for `https://hyperfunflation.com/` (canonical URL, Open Graph, Twitter Card, Schema.org JSON-LD `Organization` + `WebSite` + `ItemList`/`VideoGame` graph, skip link, top navigation `Games`, `Wallpapers`, `About Us`, `Connect`, neon hero artwork, 3 game showcase cards `Viper Island Slots™`, `Luxury Waitlist: Texas Hold’em™`, `Glitch’s Revenge: Blackjack™`, honest coming-soon `<dialog>` placeholders with no email signup, and studio footer).
- `styles.css` — Responsive dark-brick layout (`~35%` CSS black overlay + edge vignette), ambient neon light spill, pink/gold/cyan card framing, high-contrast typography, mobile single-column stacking, and `prefers-reduced-motion` support.
- `app.js` — Progressive-enhancement `<dialog>` controller for honest coming-soon previews with Escape/backdrop close and focus restoration.
- `favicon.svg` — Pure-vector neon favicon (`3.3 KB`, zero raster data) featuring the italic cyan-and-gold **H** extracted from the V2.1 Hyperfunflation™ logo.
- `robots.txt` & `sitemap.xml` — Search engine crawl directives and XML sitemap canonicalized to `https://hyperfunflation.com/`.
- `assets/*.svg` — Self-contained local production assets (pure-vector V2.1 `logo.svg` + 5 local self-contained embedded-image SVG derivatives validated via strict base64 round-trip, decoded binary SHA-256, and PNG/JPEG integrity checks; zero hotlinked Google Drive URLs, zero external CDNs, zero paid dependencies).

## Asset Provenance & Optimization

Original unedited source assets remain preserved in the approved Google Drive folder (`1ivLBEBZKWx8YWhKWi0S3gtCs4BKW8eZO`). Local production derivatives were generated from those originals:

| Production Asset | Source Original (Google Drive) | Derivative Spec |
|---|---|---|
| `assets/logo.svg` | `Hyperfunflation-logo-v2.jpeg` (`1qnacWWuPIihesDLmNs_bmqN3RZ-e14L-`) | Pure scalable vector SVG (`1466×501`, `23.7 KB`, zero raster data / zero white halos) rebuilt as smooth layered neon glass tubes (V2.1 refined stroke weight + dual-layer ambient glow; cyan/gold `HYPER` + 3 speed lines, hot-pink/cyan `FUNFLATION`, crisp vector `TM`; ticket `#270`) |
| `assets/coming-soon.svg` | `Hyperfunflation-Coming-Soon-Original.jpeg` (`1SVTMGoLVRL1Fba9sEuz2SCXPwF0aBQWH`) | `520×90` 8-bit indexed RGBA PNG matte (`12.8 KB`, CRC-32 & Adler-32 verified; white background cleanly stripped with bright inner neon cores preserved), wrapped in UTF-8 SVG |
| `assets/brick-wall.svg` | `Hyperfunflation-Brick-Wall-Original.jpeg` (`103KUeiIneB0FKJSK8tVef2dDQCPCVgx1`) | `640×360` optimized JPEG (`11.9 KB`, q22, darkened via CSS overlay `--brick-overlay: rgba(0, 0, 0, 0.35)`), wrapped in UTF-8 SVG |
| `assets/viper-island-slots.svg` | `Viper-Island-Slots-Original.jpeg` (`1TPKSQqybnQx5dUcZu663R0UGMUCZwvTM`) | `448×252` optimized JPEG (`18.1 KB`, q38), wrapped in UTF-8 SVG |
| `assets/luxury-waitlist-dark.svg` | `Luxury-Waitlist-Dark-Original.jpeg` (`1_05Uj5Z_po-U782ojKGe73mQn06Ud8HF`) | `448×252` optimized JPEG (`16.8 KB`, q44, preferred Dark Trevor variant), wrapped in UTF-8 SVG |
| `assets/glitch-revenge-blackjack.svg` | `Glitch-Revenge-Blackjack.webp` (`1tbuG493grdMVF766NXVsMyfWUovDUtqG`) | `448×252` optimized JPEG (`17.7 KB`, q38), wrapped in UTF-8 SVG |

> **Why UTF-8 SVG wrappers for raster artwork?** The `rblvnt-github` MCP `push_files` tool commits UTF-8 text blobs only. Wrapping the optimized PNG/JPEG derivatives inside standard `<svg><image href="data:..."/></svg>` containers preserves exact image fidelity without binary corruption while rendering natively in all modern browsers with zero build step. `assets/logo.svg` and `favicon.svg` are pure vector SVGs with zero embedded raster data. Both `scripts/hyperfunflation.test.mjs` and `scripts/hyperfunflation.test.ps1` enforce strict base64 round-trip, decoded binary SHA-256, and PNG CRC-32/zlib + JPEG marker/entropy-scan validation on every embedded asset.

## GitHub Pages Deployment & Porkbun Custom Domain DNS (Secure Order)

> **Important:** `rebelventures/rblvnt` already binds its single GitHub Pages custom domain to `rblvnt.com` via the root `CNAME` file. **Keep `rebelventures/rblvnt`'s root `CNAME` (`rblvnt.com`) intact at all times.** Never overwrite it with `hyperfunflation.com`. All DNS changes are performed exclusively by the domain owner (Sergio).

### Option A — Existing Site Subpath Preview (`rebelventures/rblvnt`)

- Distinct from a dedicated custom-domain origin: after independent release authorization and merge to `rebelventures/rblvnt:main`, GitHub Pages serves this directory under the existing `rblvnt.com` origin at:
  `https://rblvnt.com/hyperfunflation/`
- Because all links (`./styles.css`, `./app.js`, `./favicon.svg`, `./assets/...`) are relative, the subpath preview renders without modifying `rebelventures/rblvnt/CNAME`.

### Option B — Dedicated Custom Domain Origin (`hyperfunflation.com`)

To prevent domain-takeover exposure, **verify domain ownership and bind the dedicated GitHub Pages repository BEFORE pointing live `A`/`AAAA`/`CNAME` traffic records in Porkbun DNS**:

1. **Verify domain ownership in GitHub first (before traffic cutover):**
   - In the `rebelventures` GitHub organization/account **Settings → Pages → Verified domains**, add `hyperfunflation.com` to generate GitHub's ownership challenge `TXT` record (`_github-pages-challenge-rebelventures` / `_github-pages-challenge-<owner>`).
   - Provide the exact `TXT` host, value, and TTL (`600`) privately to Sergio (domain owner) to add in Porkbun DNS.
   - Wait for GitHub to confirm `hyperfunflation.com` as a **verified domain** before proceeding.
2. **Create, deploy, and bind the dedicated GitHub Pages origin (before pointing traffic):**
   - Create a separate dedicated GitHub repository (e.g., `rebelventures/hyperfunflation`) and publish the contents of `hyperfunflation/` to its root (`index.html`, `styles.css`, `app.js`, `favicon.svg`, `robots.txt`, `sitemap.xml`, `assets/`).
     *(Optional social-preview upgrade once on a git-enabled repo: add a `1200×630` raster `og-card.jpg`, link it via `og:image` / `twitter:image`, and switch `twitter:card` to `summary_large_image`.)*
   - Enable **Settings → Pages → Deploy from a branch** (`main` / `/(root)`) and verify the default Pages origin (`https://rebelventures.github.io/hyperfunflation/`) loads cleanly.
   - In that dedicated repository's **Settings → Pages → Custom domain**, enter `hyperfunflation.com` and click **Save** so GitHub binds the domain to `rebelventures/hyperfunflation` (creating that repository's own `CNAME` file without touching `rebelventures/rblvnt/CNAME`).
3. **Point live traffic in Porkbun DNS (Sergio only — AFTER steps 1 and 2):**
   - Remove default parking `ALIAS`/`A`/`CNAME` records for `@` and `www` (keep the GitHub ownership verification `TXT` record in place).
   - Add the following exact Porkbun DNS records:

| Type | Host | Value / Target | TTL | Purpose |
|---|---|---|---|---|
| `TXT` | `_github-pages-challenge-rebelventures` *(exact host from GitHub)* | *(GitHub-issued verification token)* | `600` | Domain ownership verification (keep after cutover) |
| `A` | *(blank / `@`)* | `185.199.108.153` | `600` | GitHub Pages apex IPv4 |
| `A` | *(blank / `@`)* | `185.199.109.153` | `600` | GitHub Pages apex IPv4 |
| `A` | *(blank / `@`)* | `185.199.110.153` | `600` | GitHub Pages apex IPv4 |
| `A` | *(blank / `@`)* | `185.199.111.153` | `600` | GitHub Pages apex IPv4 |
| `AAAA` | *(blank / `@`)* | `2606:50c0:8000::153` | `600` | GitHub Pages apex IPv6 |
| `AAAA` | *(blank / `@`)* | `2606:50c0:8001::153` | `600` | GitHub Pages apex IPv6 |
| `AAAA` | *(blank / `@`)* | `2606:50c0:8002::153` | `600` | GitHub Pages apex IPv6 |
| `AAAA` | *(blank / `@`)* | `2606:50c0:8003::153` | `600` | GitHub Pages apex IPv6 |
| `CNAME` | `www` | `rebelventures.github.io` | `600` | Redirect `www.hyperfunflation.com` to GitHub Pages |

4. **Enable Enforce HTTPS and verify post-publication:**
   - Wait for GitHub Pages DNS check and TLS certificate provisioning, then enable **Enforce HTTPS**.
   - Verify live HTTPS URL (`https://hyperfunflation.com/`), HTTP→HTTPS and `www`→apex redirect chains, and HTTP `200` on all assets (`styles.css`, `app.js`, `favicon.svg`, `assets/*.svg`), then report the tested URL, redirect chain, asset checks, and exact Porkbun record set privately before closing ticket `#236`.
