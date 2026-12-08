// Password gate for everything under /tracker (the page and its API).
//
// Needs, on the Cloudflare Pages project:
//   TRACKER_PASSWORD  secret: the password you type to get in
//   TRACKER_SECRET    secret: a long random string that signs the login cookie
//   TRACKER_KV        KV namespace binding: stores your portfolio, and counts failed logins

const COOKIE = "tracker_session";
const SESSION_DAYS = 30;
const MAX_FAILS = 8; // wrong passwords allowed per IP...
const FAIL_WINDOW = 15 * 60; // ...in this many seconds

const enc = new TextEncoder();

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Compare two strings without revealing where they differ.
async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function getCookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

async function makeSession(secret) {
  const expires = Date.now() + SESSION_DAYS * 86400 * 1000;
  return `${expires}.${await hmac(secret, `tracker:${expires}`)}`;
}

async function validSession(token, secret) {
  if (!token) return false;
  const [expires, sig] = token.split(".");
  if (!expires || !sig || Number(expires) < Date.now()) return false;
  return safeEqual(sig, await hmac(secret, `tracker:${expires}`));
}

const cookieHeader = (value, maxAge) => `${COOKIE}=${value}; Path=/tracker; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

const PRIVATE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

function loginPage(message = "", status = 200) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Portfolio | Room of Requirement</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant:wght@500;600&family=DM+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  *{box-sizing:border-box;margin:0}
  body{min-height:100vh;display:grid;place-items:center;background:#0B1929;color:#0B1929;font:15px/1.5 'DM Sans',system-ui,sans-serif;padding:20px}
  form{width:min(360px,100%);background:#F8FAFB;border-radius:16px;padding:32px 28px;box-shadow:0 30px 60px -30px rgba(0,0,0,.6)}
  .mark{font:600 13px 'DM Sans',sans-serif;letter-spacing:.02em;color:#94561A;margin-bottom:10px}
  h1{font:600 34px/1.05 'Cormorant',Georgia,serif;margin-bottom:6px}
  p{color:#4A6080;font-size:14px;margin-bottom:22px}
  label{display:block;font-size:13px;font-weight:500;margin-bottom:6px}
  input{width:100%;padding:12px 14px;border-radius:10px;border:1px solid #C8D6E5;background:#fff;font-size:16px;color:#0B1929}
  input:focus{outline:2px solid #2468CC;outline-offset:1px;border-color:#2468CC}
  button{width:100%;margin-top:14px;padding:12px;border:0;border-radius:10px;background:#0B1929;color:#fff;font:600 15px 'DM Sans',sans-serif;cursor:pointer;min-height:46px}
  button:hover{background:#1B3A6B}
  .err{color:#B3261E;font-size:13px;margin-top:12px}
</style></head>
<body>
  <form method="post" action="/tracker/login">
    <div class="mark">Room of Requirement</div>
    <h1>Portfolio</h1>
    <p>Private page.</p>
    <label for="pw">Password</label>
    <input id="pw" type="password" name="password" autocomplete="current-password" autofocus required>
    <button type="submit">Sign in</button>
    ${message ? `<div class="err" role="alert">${message}</div>` : ""}
  </form>
</body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...PRIVATE_HEADERS } });
}

async function handleLogin(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const failKey = `loginfail:${ip}`;
  const fails = Number((await env.TRACKER_KV.get(failKey)) || 0);
  if (fails >= MAX_FAILS) return loginPage("Too many attempts. Try again in 15 minutes.", 429);

  let password = "";
  try {
    password = String((await request.formData()).get("password") || "");
  } catch {
    return loginPage("Something went wrong. Try again.", 400);
  }
  if (!(await safeEqual(password, env.TRACKER_PASSWORD))) {
    await env.TRACKER_KV.put(failKey, String(fails + 1), { expirationTtl: FAIL_WINDOW });
    return loginPage("That password isn't right.", 401);
  }
  await env.TRACKER_KV.delete(failKey);
  return new Response(null, {
    status: 303,
    headers: { Location: "/tracker/", "Set-Cookie": cookieHeader(await makeSession(env.TRACKER_SECRET), SESSION_DAYS * 86400), ...PRIVATE_HEADERS },
  });
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);

  if (!env.TRACKER_PASSWORD || !env.TRACKER_SECRET || !env.TRACKER_KV) {
    return new Response("Tracker isn't set up yet: add TRACKER_PASSWORD, TRACKER_SECRET and the TRACKER_KV binding in Cloudflare Pages.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...PRIVATE_HEADERS },
    });
  }

  if (url.pathname === "/tracker/login") {
    if (request.method === "POST") return handleLogin(request, env);
    return Response.redirect(new URL("/tracker/", url), 303);
  }
  if (url.pathname === "/tracker/logout") {
    return new Response(null, { status: 303, headers: { Location: "/tracker/", "Set-Cookie": cookieHeader("", 0), ...PRIVATE_HEADERS } });
  }

  if (!(await validSession(getCookie(request, COOKIE), env.TRACKER_SECRET))) {
    if (url.pathname.startsWith("/tracker/api/")) {
      return new Response(JSON.stringify({ error: "signed_out" }), { status: 401, headers: { "Content-Type": "application/json", ...PRIVATE_HEADERS } });
    }
    return loginPage();
  }

  const res = await next();
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(PRIVATE_HEADERS)) out.headers.set(k, v);
  return out;
}
