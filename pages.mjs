#!/usr/bin/env node
/**
 * Opens Foony's pages outside the games (home, shop, news, profile and so on) in a real browser on
 * GitHub's Mac machines, and reports what looks broken. Run by .github/workflows/safari-games.yml
 * when its "probe" input is "pages". sweep.mjs checks the games.
 *
 * For each page: load it, scroll to the bottom so late pictures load, save screenshots of the top
 * and of the next screen, and look for the crash screen, an empty page, sideways scroll, pictures
 * that failed to load, and page errors. Then it does two things a visitor does: open the login box
 * from the home page, and follow a link from /games to a game page and come Back.
 *
 * It presses nothing else. The home page's room cards open real players' rooms, and shop and event
 * buttons spend or claim things. It never logs in.
 *
 * Env: WEBDRIVER_URL, SIMULATOR_UDID, CAPABILITIES, BASE_URL, OUT_DIR and TARGET as in sweep.mjs.
 *   PAGES  "all" (default) or paths, comma separated, e.g. "/,/shop". The workflow's "games" box fills it.
 *
 * Exits 1 when a page has any problem but page errors, or one of the two visitor steps fails.
 */
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {FULLSCREEN_AD_HASH, HOOK_SCRIPT, closePrivacyBox, saveFrozenReport, sleep, startSession} from './driver.mjs';

const BASE_URL = process.env.BASE_URL ?? 'https://foony.com';
const OUT_DIR = path.resolve(process.env.OUT_DIR ?? 'safari-results');
const TARGET = process.env.TARGET ?? 'safari';
const SHOTS_DIR = path.join(OUT_DIR, 'shots', `pages-${TARGET.replace(/[^A-Za-z0-9.-]+/g, '_')}`);
/** One page of each kind, plus a right-to-left language and one with large letters of its own. */
const PAGES = [
  '/', '/games', '/games/chess', '/games/8-ball-pool-online-billiards', '/shop', '/explore', '/mvp', '/bank', '/rooms',
  '/christmas', '/christmas-shop', '/christmas-tree', '/news', '/changelog', '/posts', '/polls', '/gallery', '/giving-tree',
  '/merchant-square', '/healing-onsen', '/@Acorn', '/register', '/refer', '/support', '/about', '/realtime',
  '/terms', '/ar', '/ja/games',
];
/** How long a page gets to draw after its load event. */
const DRAW_WAIT_MS = 6_000;
/** Long pages are scrolled this many screens at most. */
const MAX_SCROLLS = 12;
/** A page with fewer letters than this (menus included) drew nothing useful. The menus alone are about 30. */
const MIN_PAGE_LETTERS = 40;
/** How long the login box, a game page or the page behind Back gets to show. */
const STEP_WAIT_MS = 15_000;

const PAGE_SCRIPT = `
  const text = document.body.innerText;
  return {
    path: location.pathname + location.hash,
    title: document.title,
    letters: text.trim().length,
    heading: ((document.querySelector('h1') || {}).innerText || '').slice(0, 80),
    crashScreen: text.includes('Click the error to copy it'),
    loadingText: (text.match(/^Loading.{0,40}$/m) || [null])[0],
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    brokenPictures: [...document.images].filter((image) => image.currentSrc && image.complete && image.naturalWidth === 0
      && new URL(image.currentSrc, location.href).hostname.endsWith('foony.com')).map((image) => image.currentSrc).slice(0, 10),
  };
`;

/** Defines findLoginButton(), the visible Log In button, or undefined. */
const LOGIN_BUTTON_SCRIPT = `
  const findLoginButton = () => [...document.querySelectorAll('button, a')].find((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && /^(Log In|Log In \\/ Sign Up|Sign Up)$/i.test(element.innerText.trim());
  });
`;

mkdirSync(SHOTS_DIR, {recursive: true});
const session = await startSession({target: TARGET, shotsDir: SHOTS_DIR});
console.log(`[safari-pages] ${TARGET}: ${session.browser}`);
const results = [];
try {
  const pages = (process.env.PAGES ?? 'all') === 'all' ? PAGES : process.env.PAGES.split(',').map((page) => page.trim()).filter(Boolean);
  for (const page of pages) {
    await record(page, () => checkPage(page));
  }
  await record('open the login box', openLoginBox);
  await record('go to a game page and come Back', visitGameAndGoBack);
} finally {
  await session.stop();
}
const summary = buildSummary();
writeFileSync(path.join(OUT_DIR, `${path.basename(SHOTS_DIR)}.md`), summary);
writeFileSync(path.join(OUT_DIR, `${path.basename(SHOTS_DIR)}.json`), JSON.stringify(results, null, 1));
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
process.exit(results.some((result) => result.problems.length > 0) ? 1 : 0);

/** Runs one check, adds the page errors seen meanwhile, and keeps going when the check itself throws. */
async function record(name, check) {
  let result;
  try {
    result = await check();
  } catch (error) {
    result = {problems: [`script failed: ${String(error.message).split('\n')[0].slice(0, 300)}`]};
    if (/stuck/.test(error.message)) {
      result.problems[0] = `the browser froze: ${String(error.message).split('\n')[0].slice(0, 200)}`;
      results.push({name, target: TARGET, browser: session.browser, ...result, errors: []});
      console.log(`[safari-pages] ${TARGET} ${name}: ${result.problems[0]}`);
      saveFrozenReport(SHOTS_DIR, name.replace(/[^A-Za-z0-9-]+/g, '_'));
      await restartFrozenBrowser();
      return;
    }
  }
  const errors = await session.run('return (window.__safariSweepErrors || []).splice(0)').catch(() => []);
  results.push({name, target: TARGET, browser: session.browser, ...result, errors});
  console.log(`[safari-pages] ${TARGET} ${name}: ${result.problems.join('; ') || 'ok'}${errors.length > 0 ? ` (${errors.length} page errors)` : ''}`);
}

/** Ends a frozen Safari, which never closes by itself, and starts a new one, so the other pages still get checked. */
async function restartFrozenBrowser() {
  if (process.platform === 'darwin') {
    for (const name of ['Safari', 'com.apple.WebKit.WebContent']) {
      try {
        execFileSync('killall', ['-9', name]);
      } catch (error) {
        console.log(`[safari-pages] nothing to end for ${name}`);
      }
    }
    await sleep(3_000);
  }
  await session.restart();
}

/** Loads one page, scrolls through it, and lists what looks broken. */
async function checkPage(page) {
  await open(page);
  const name = page.replace(/[^A-Za-z0-9-]+/g, '_').replace(/^_|_$/g, '') || 'home';
  await session.saveShot(name);
  for (let i = 0; i < MAX_SCROLLS; i++) {
    const isAtEnd = await session.run('scrollBy(0, innerHeight * 0.9); return scrollY + innerHeight >= document.documentElement.scrollHeight - 5;');
    await sleep(500);
    if (i === 0) {
      await sleep(1_000);
      await session.saveShot(`${name}-2`);
    }
    if (isAtEnd) {
      break;
    }
  }
  await sleep(1_500);
  const state = await session.run(PAGE_SCRIPT);
  const problems = [];
  if (state.crashScreen) {
    problems.push('crash screen');
  }
  if (state.letters < MIN_PAGE_LETTERS) {
    problems.push(`almost empty page (${state.letters} letters)`);
  }
  if (state.loadingText) {
    problems.push(`still says "${state.loadingText}"`);
  }
  if (state.overflowX > 0) {
    problems.push(`page scrolls sideways by ${state.overflowX}px`);
  }
  if (state.brokenPictures.length > 0) {
    problems.push(`pictures that did not load: ${state.brokenPictures.join(' ')}`);
  }
  return {...state, problems};
}

/** Opens the login box from the home page's header, and checks that it offers a way to log in. */
async function openLoginBox() {
  await open('/');
  // The button shows once the guest login is done.
  const didShow = await waitFor(`${LOGIN_BUTTON_SCRIPT} return Boolean(findLoginButton());`);
  if (!didShow) {
    await session.saveShot('login');
    return {problems: ['no Log In button on the home page']};
  }
  const button = await session.run(`${LOGIN_BUTTON_SCRIPT} return findLoginButton();`);
  await session.click(button);
  const didOpen = await waitFor(`return [...document.querySelectorAll('[role="dialog"]')].some((dialog) => /Google/i.test(dialog.innerText));`);
  await sleep(1_000);
  await session.saveShot('login');
  return {problems: didOpen ? [] : ['the login box did not open, or has no Google button']};
}

/** Follows the link to chess on /games, as a visitor would, then goes Back to the list. */
async function visitGameAndGoBack() {
  await open('/games');
  const link = await session.run(`
    const match = [...document.querySelectorAll('a[href="/games/chess"]')].find((element) => element.getBoundingClientRect().width > 0);
    if (match) {
      match.scrollIntoView({block: 'center'});
    }
    return match || null;
  `);
  if (!link) {
    return {problems: ['no link to chess on /games']};
  }
  await session.click(link);
  if (!(await waitFor(`return location.pathname === '/games/chess' && /chess/i.test((document.querySelector('h1') || {}).innerText || '');`))) {
    await session.saveShot('visit-game');
    return {problems: ['the chess page did not show after pressing its link']};
  }
  await session.saveShot('visit-game');
  await session.run('history.back(); return true;');
  const didReturn = await waitFor(`return location.pathname === '/games' && document.querySelectorAll('a[href^="/games/"]').length > 10;`);
  await sleep(1_000);
  await session.saveShot('visit-back');
  return {problems: didReturn ? [] : ['Back did not return to the games list']};
}

/** Loads a page, waits for it to draw, and closes Google's US privacy box. */
async function open(page) {
  await session.go(BASE_URL + page);
  await session.run(HOOK_SCRIPT);
  await sleep(DRAW_WAIT_MS);
  await closePrivacyBox(session);
}

/** Runs `script` until it returns true. Closes a full-screen ad with Back, as a visitor can. Returns false after STEP_WAIT_MS. */
async function waitFor(script) {
  const endAt = performance.now() + STEP_WAIT_MS;
  while (performance.now() < endAt) {
    if (await session.run(script)) {
      return true;
    }
    await session.run('if (location.hash === arguments[0]) { history.back(); } return true;', FULLSCREEN_AD_HASH);
    await sleep(500);
  }
  return false;
}

/** Builds the markdown summary: one row per check, then every page error. */
function buildSummary() {
  const lines = [`## Pages in ${TARGET} (${session.browser})`, '', '| Page | Result | Errors |', '| --- | --- | --- |'];
  for (const result of results) {
    lines.push(`| ${result.name} | ${result.problems.length > 0 ? `❌ ${result.problems.join('; ')}` : '✅ ok'} | ${result.errors.length} |`);
  }
  const errorLines = results.flatMap((result) => result.errors.map((error) => `- ${result.name}: \`${error.split('\n')[0].slice(0, 200).replaceAll('`', "'")}\``));
  if (errorLines.length > 0) {
    lines.push('', '### Page errors', ...errorLines);
  }
  return lines.join('\n') + '\n\n';
}
