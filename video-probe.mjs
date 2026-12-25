#!/usr/bin/env node
/**
 * Finds out which videos freeze Safari. Run by .github/workflows/safari-games.yml when its "probe"
 * input is "videos".
 *
 * Safari 27.2 froze on every full load of foony.com/christmas (2026-12-25). Its main thread waited
 * forever for a lock in its own WebM player (AudioVideoRendererRemote::videoLayerSize). The server's
 * HTML has a small looping WebM there, which the page swaps for a picture in Safari. This opens small
 * pages, served from this machine, that each hold one part of that: the video alone, the video swapped
 * for a picture, other videos of the site, and the live HTML with and without its video. Each page is
 * watched for WATCH_MS. A page that stops answering is a freeze.
 *
 * Env: WEBDRIVER_URL, SIMULATOR_UDID, CAPABILITIES, BASE_URL, OUT_DIR and TARGET as in sweep.mjs.
 *   PAGES  "all" (default) or parts of the page names below, comma separated, e.g. "canvas,tree picture"
 *   ROUNDS  how many times each page is tried (default 3)
 *   COMMAND_TIMEOUT_MS  how long a page may stay silent before it counts as frozen
 *
 * Exits 0 when every page was tried, frozen or not: the table is the answer.
 */
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import path from 'node:path';
import {endFrozenSafari, saveFrozenReport, sleep, startSession} from './driver.mjs';

const BASE_URL = process.env.BASE_URL ?? 'https://foony.com';
const OUT_DIR = path.resolve(process.env.OUT_DIR ?? 'safari-results');
const TARGET = process.env.TARGET ?? 'safari';
const SHOTS_DIR = path.join(OUT_DIR, 'shots');
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const PORT = 8123;
/** How long each page is watched. The Christmas video is 1.1 s long, so it starts again about 18 times. */
const WATCH_MS = 20_000;
const TREE_VIDEO = '/img/events/christmas/tree.webm';
const TREE_PICTURE = '/img/events/christmas/town/townTree.webp';
/** One of Jigsaw's clips, played from this script's own server. */
const MP4_URL = 'https://storage.googleapis.com/foony/jigsawVideos/koi-pond.mp4';

const liveHtml = await loadLiveHtml('/christmas');
const LIVE_VIDEO = /<video\b[^>]*>\s*<\/video>/i;
if (!LIVE_VIDEO.test(liveHtml)) {
  console.log('[video-probe] the live Christmas page has no video in its HTML now');
}

/**
 * The live games page, which showed a white scroll bar in Safari (2026-12-25). Its full stylesheet
 * arrives after the first paint, and only that one has the scroll bar rules. SCROLL_BAR_RULES are the
 * same rules, for a copy of the page that has them from the start.
 */
const gamesHtml = await loadLiveHtml('/games');
const SCROLL_BAR_RULES = '::-webkit-scrollbar{height:6px;width:6px}::-webkit-scrollbar-track{background:rgba(27,10,56,0);border-radius:6px}::-webkit-scrollbar-thumb{background-color:rgb(var(--scrollbar-thumb));border-radius:6px}';

/** Name of each page, and its HTML, or the address of a real page whose first video gets scrolled to. */
const ALL_PAGES = {
  'tree video alone': videoPage(TREE_VIDEO),
  'tree video alone, no loop': videoPage(TREE_VIDEO, {attributes: 'autoplay muted playsinline'}),
  'tree video, swapped for a picture at once': videoPage(TREE_VIDEO, {swapAfterMs: 0}),
  'tree video, swapped for a picture after 1 s': videoPage(TREE_VIDEO, {swapAfterMs: 1_000}),
  'tree picture alone': `<!doctype html><title>picture</title><img width="450" src="${BASE_URL}${TREE_PICTURE}">`,
  'live HTML with its video': liveHtml,
  'live HTML, video taken out': liveHtml.replace(LIVE_VIDEO, `<img class="w-4/5 self-center" src="${TREE_PICTURE}">`),
  'Valentine carriage (vp9)': videoPage('/img/events/valentines/carriage.webm'),
  'chess castling from a post (vp9)': videoPage('/img/posts/chess/Chess_Castling.webm'),
  // Whether a clip can show its first frame safely when nothing ever starts it.
  'unstarted clip, preload metadata': videoPage('/img/posts/chess/Chess_Castling.webm', {attributes: 'preload="metadata" muted playsinline'}),
  'unstarted clip, preload auto': videoPage('/img/posts/chess/Chess_Castling.webm', {attributes: 'preload="auto" muted playsinline'}),
  'Halloween house (vp8)': videoPage('/img/events/halloween/HalloweenHouse.webm'),
  'jigsaw clip (mp4)': videoPage('https://storage.googleapis.com/foony/jigsawVideos/koi-pond.mp4'),
  // foony.com sends a whole file and never a part of it. Does Safari play an MP4 from such a server?
  'mp4, whole file only': videoPage(`http://localhost:${PORT}/whole.mp4`),
  'mp4, sent in parts': videoPage(`http://localhost:${PORT}/parts.mp4`),
  'mp4, loaded by a script': `<!DOCTYPE html><title>probe</title><video muted loop playsinline width="600"></video><script>
    fetch('/whole.mp4').then((response) => response.blob()).then((blob) => {
      const video = document.querySelector('video');
      video.src = URL.createObjectURL(blob);
      video.play();
    });
  </script>`,
  'live Christmas page': `${BASE_URL}/christmas`,
  'live Valentine page': `${BASE_URL}/valentines`,
  'live chess guide': `${BASE_URL}/games/chess`,
  'live Foon-o guide': `${BASE_URL}/games/foono-online-card-game`,
  'scroll bars, live games HTML': gamesHtml,
  'scroll bars, rules in the inline CSS': gamesHtml.replace('<style>', () => `<style>${SCROLL_BAR_RULES}`),
  // Nothing of Foony's: whether this machine's browser draws a canvas at all. Safari on GitHub's macOS 15
  // showed Foony's canvas games with an empty table, and on macOS 26 not even the picture page above.
  'plain 2D canvas': canvasPage(`
    const context = canvas.getContext('2d');
    context.fillStyle = 'red';
    context.fillRect(0, 0, 400, 400);
    context.fillStyle = 'lime';
    context.beginPath();
    context.arc(200, 200, 100, 0, 7);
    context.fill();`),
  'plain WebGL canvas': canvasPage(`
    const gl = canvas.getContext('webgl2');
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, 400, 400);
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.scissor(100, 100, 200, 200);
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);`),
};
const nameParts = (process.env.PAGES ?? 'all') === 'all' ? [''] : process.env.PAGES.split(',').map((part) => part.trim());
const PAGES = Object.fromEntries(Object.entries(ALL_PAGES).filter(([name]) => nameParts.some((part) => name.includes(part))));

mkdirSync(SHOTS_DIR, {recursive: true});
const mp4 = Object.keys(PAGES).some((name) => name.startsWith('mp4')) ? Buffer.from(await (await fetch(MP4_URL)).arrayBuffer()) : null;
const server = createServer((request, response) => {
  if (request.url.endsWith('.mp4')) {
    sendMp4(request, response);
    return;
  }
  const html = Object.values(PAGES)[Number(request.url.slice(1))];
  response.writeHead(html ? 200 : 404, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
  response.end(html ?? '');
}).listen(PORT);
const session = await startSession({target: TARGET, shotsDir: SHOTS_DIR});
console.log(`[video-probe] ${TARGET}: ${session.browser}`);
/** Results of each round by page name, e.g. ["ok", "froze after 0 s"]. */
const results = Object.fromEntries(Object.keys(PAGES).map((name) => [name, []]));
let reportCount = 0;
try {
  for (let round = 1; round <= ROUNDS; round++) {
    for (const [index, name] of Object.keys(PAGES).entries()) {
      const result = await watch(index, name, round);
      results[name].push(result);
      console.log(`[video-probe] ${TARGET} round ${round}, ${name}: ${result}`);
    }
  }
} finally {
  await session.stop();
  server.close();
}
const summary = [
  `## Videos in ${TARGET} (${session.browser})`, '', '| Page | Rounds |', '| --- | --- |',
  ...Object.entries(results).map(([name, rounds]) => `| ${name} | ${rounds.join(', ')} |`), '',
].join('\n');
writeFileSync(path.join(OUT_DIR, 'videos.md'), summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
process.exit(0);

/** Sends the MP4: /parts.mp4 answers a Range request with that part, /whole.mp4 always sends everything, as foony.com does. */
function sendMp4(request, response) {
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
  console.log(`[video-probe] ${request.method} ${request.url}, range ${request.headers.range ?? 'none'}`);
  if (request.url === '/parts.mp4' && range) {
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : mp4.length - 1, mp4.length - 1);
    response.writeHead(206, {'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${mp4.length}`, 'Content-Length': end - start + 1});
    response.end(mp4.subarray(start, end + 1));
    return;
  }
  response.writeHead(200, {'Content-Type': 'video/mp4', 'Content-Length': mp4.length});
  response.end(mp4);
}

/** Opens one page and asks it once a second how its video is doing. Returns "ok (…)" or "FROZE after N s". */
async function watch(index, name, round) {
  const startedAt = performance.now();
  let state = 'no answer yet';
  let answeredAt = startedAt;
  try {
    await session.go(PAGES[name].startsWith('https:') ? PAGES[name] : `http://localhost:${PORT}/${index}`);
    while (performance.now() - startedAt < WATCH_MS) {
      state = await session.run(`
        const video = document.querySelector('video');
        if (window.canvasColour) {
          return 'middle of the canvas reads ' + window.canvasColour;
        }
        // Foony's own bar is 6 px wide, Safari's own is wider.
        const barWidths = [...document.querySelectorAll('.overflow-y-auto')]
          .map((element) => element.offsetWidth - element.clientWidth)
          .filter((width) => width > 0);
        if (!video && barWidths.length > 0) {
          return 'scroll bars ' + barWidths.join(', ') + ' px wide, full stylesheet ' + (document.querySelector('[data-foony-full-css]')?.media ?? 'missing');
        }
        if (video) {
          video.scrollIntoView({block: 'center'});
        }
        return video ? 'video at ' + video.currentTime.toFixed(1) + ' s, ready ' + video.readyState + (video.paused ? ', paused' : ', playing') : 'no video on the page';
      `);
      answeredAt = performance.now();
      await sleep(1_000);
    }
    if (round === 1) {
      await session.saveShot(name.replace(/[^A-Za-z0-9]+/g, '-'));
    }
    return `ok (${state})`;
  } catch (error) {
    if (!/stuck/.test(error.message)) {
      return `script failed: ${error.message.slice(0, 200)}`;
    }
    const frozenAfterS = Math.round((answeredAt - startedAt) / 1000);
    // Three reports are enough to see whether each freeze is the same one.
    if (reportCount < 3) {
      reportCount++;
      await saveFrozenReport(SHOTS_DIR, `${reportCount}-${name.replace(/[^A-Za-z0-9]+/g, '-')}`);
    }
    await endFrozenSafari();
    await session.restart();
    return `FROZE after ${frozenAfterS} s (${state})`;
  }
}

/** A live page's HTML as Safari gets it, without its scripts, so only the browser's own work is left. */
async function loadLiveHtml(pagePath) {
  return (await (await fetch(`${BASE_URL}${pagePath}`)).text())
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<link\b[^>]*rel="modulepreload"[^>]*>/gi, '')
    .replace(/(<link\b[^>]*rel="stylesheet"[^>]*?)\scrossorigin/gi, '$1')
    .replace(/<head>/i, `<head><base href="${BASE_URL}/">`);
}

/** A page with one canvas that `draw` paints red with green in the middle on every frame. It reads the middle's colour back. */
function canvasPage(draw) {
  return `<!doctype html><title>canvas</title><canvas width="400" height="400"></canvas><script>
    const canvas = document.querySelector('canvas');
    const copy = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
    requestAnimationFrame(function drawFrame() {
      ${draw}
      copy.drawImage(canvas, 200, 200, 1, 1, 0, 0, 1, 1);
      window.canvasColour = [...copy.getImageData(0, 0, 1, 1).data].join(',');
      requestAnimationFrame(drawFrame);
    });
  </script>`;
}

/** A page with one video, drawn at the size the Christmas page uses. With `swapAfterMs`, a script replaces it with the picture. */
function videoPage(source, {attributes = 'autoplay loop muted playsinline', swapAfterMs} = {}) {
  const url = source.startsWith('http') ? source : BASE_URL + source;
  const swap = swapAfterMs === undefined ? '' : `<script>
    setTimeout(() => {
      const picture = new Image();
      picture.src = '${BASE_URL}${TREE_PICTURE}';
      document.querySelector('video').replaceWith(picture);
    }, ${swapAfterMs});
  </script>`;
  return `<!doctype html><title>video</title><video width="450" height="450" ${attributes} src="${url}"></video>${swap}`;
}
