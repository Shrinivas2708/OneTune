import { Hono } from "hono";
import type { AppEnv } from "../types";

/**
 * Human-readable page at the API root. Web filters (Palo Alto PAN-DB and
 * others) put domains that only answer with JSON or 404 into "insufficient
 * content", which many networks block. A real page about the service lets
 * their crawlers categorize the domain properly.
 */

const SITE = "https://onetune.shribuilds.in";

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OneTune API · Music streaming backend</title>
<meta name="description" content="OneTune is a free music streaming app for Android and the web. Search songs, albums and artists from YouTube and JioSaavn, import Spotify playlists, build a library and stream or download music.">
<link rel="canonical" href="${SITE}">
<link rel="icon" href="${SITE}/assets/icon.png">
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; background: #000; color: #fff;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; line-height: 1.6;
    background-image: radial-gradient(60% 50% at 85% 0%, rgba(30,215,96,.18), transparent 70%); }
  main { max-width: 760px; margin: 0 auto; padding: 72px 24px; }
  .eyebrow { color: #1ed760; font-size: 12px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; }
  h1 { font-size: clamp(32px, 6vw, 48px); line-height: 1.05; letter-spacing: -.03em; margin: 12px 0 16px; }
  h2 { font-size: 20px; margin: 40px 0 8px; }
  p, li { color: #b3b3b3; }
  ul { padding-left: 20px; }
  a { color: #1ed760; }
  .links { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 28px; }
  .links a { text-decoration: none; padding: 10px 18px; border-radius: 999px; border: 1px solid #333; color: #fff; font-weight: 600; font-size: 14px; }
  .links a.primary { background: #1ed760; border-color: #1ed760; color: #000; }
  footer { margin-top: 56px; font-size: 13px; color: #6a6a6a; }
</style>
</head>
<body>
<main>
  <p class="eyebrow">OneTune · Music streaming</p>
  <h1>The backend for the OneTune music app</h1>
  <p>OneTune is a free music streaming app for Android and the web. This server powers it: search, streaming, downloads, playlists and your library.</p>
  <div class="links">
    <a class="primary" href="${SITE}">Visit OneTune</a>
    <a href="${SITE}/#download">Download for Android</a>
    <a href="${SITE}/status">Service status</a>
  </div>

  <h2>What you can do with OneTune</h2>
  <ul>
    <li>Search songs, albums, artists and playlists across YouTube and JioSaavn</li>
    <li>Stream music in high quality, or download tracks to listen offline</li>
    <li>Import your Spotify playlists, albums and liked tracks</li>
    <li>Build a library with liked songs, playlists and listening history</li>
    <li>Get recommendations from what you listen to</li>
  </ul>

  <h2>About this address</h2>
  <p>This is the OneTune API, used by the OneTune Android app and website. It is not meant to be browsed directly. To listen to music, open <a href="${SITE}">onetune.shribuilds.in</a>.</p>

  <footer>OneTune · Music streaming for Android and the web · <a href="${SITE}">onetune.shribuilds.in</a></footer>
</main>
</body>
</html>`;

export const homeRoutes = new Hono<AppEnv>();

homeRoutes.get("/", (c) => {
  c.header("Cache-Control", "public, max-age=3600");
  return c.html(page);
});

homeRoutes.get("/robots.txt", (c) =>
  c.text("User-agent: *\nAllow: /$\nAllow: /status\nDisallow: /v1/\n"),
);
