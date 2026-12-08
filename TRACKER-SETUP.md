# Portfolio tracker setup

A private page at `/tracker` that shows your India and US stocks as one portfolio in rupees, with live prices, SIPs, a watchlist and value over time. Everything under `/tracker` sits behind a password. Your holdings are stored in Cloudflare KV, not in this repository, so nothing private is in the code.

This needs the site to be served by **Cloudflare Pages**, because the password check and price feed run as Pages Functions (`functions/tracker/`). `_routes.json` makes those functions run only for `/tracker`, so the rest of the site is untouched.

## One-time setup (about 5 minutes)

1. **Storage.** In Cloudflare: Workers & Pages → KV → Create namespace, named `tracker`.
2. **Bind it.** Open your Pages project → Settings → Bindings → Add → KV namespace. Variable name `TRACKER_KV`, namespace `tracker`.
3. **Secrets.** Same project → Settings → Variables and secrets → add two, type *Secret*:
   - `TRACKER_PASSWORD`: the password you'll type.
   - `TRACKER_SECRET`: a long random string (e.g. run `openssl rand -hex 32`). Changing it signs everyone out.
4. **Deploy.** Merge to the branch Cloudflare deploys from, or click Retry deployment so the new bindings take effect.
5. **Load your portfolio.** Open `yoursite/tracker`, sign in, then *Your data → Import backup file* and choose your private `portfolio-import.json`. Delete that file from your Downloads afterwards if you like; *Download backup* gives you a fresh one any time.

Never set `TRACKER_MOCK_QUOTES` or `TRACKER_MOCK_DATA` on the live site; they're for local testing only.

## Using it

- **Add or edit:** *Add stock* checks a ticker has a live price first. Tap any row to change quantity, average cost, sector or note, move it to the watchlist, or remove it.
  NSE: trading symbol (`TCS`). BSE: symbol or scrip code. US: plain ticker (`NVDA`); pick NASDAQ or NYSE.
- **Refresh India holdings from your broker:** *Update India holdings from broker CSV* reads the same equity export you download from your broker (Symbol, Qty, Avg.Price). It shows what will change before applying. US holdings, SIPs and the watchlist aren't touched.
- **SIPs:** monthly cost is worked out at live prices, with weekly SIPs counted as 52/12 instalments a month. Paused SIPs stay listed but cost nothing.
- **History:** one point is saved per day (Indian date) whenever the page loads with all prices.

## Notes

- Prices come from Yahoo Finance's public chart data, cached about two minutes. It's unofficial and can change without notice. If a row shows "no price", open it and enter a manual price.
- US cost is converted at today's USD/INR, so the rupee gain on US stocks includes currency moves.
- Security: one password, a signed HttpOnly cookie valid 30 days, lockout after 8 wrong tries per IP for 15 minutes, `noindex` headers. For extra protection, add Cloudflare Zero Trust → Access in front of `/tracker*` (free for one person, adds an email code).
- Sign out with the button in the header or `/tracker/logout`.
