#!/usr/bin/env node
/**
 * Plays Foony's live games in real Safari, on a Mac or in the iOS Simulator, through Apple's
 * safaridriver. Run by .github/workflows/safari-games.yml on GitHub's Mac runners. Any W3C
 * WebDriver server works, so it can be tried locally with chromedriver (see CAPABILITIES).
 *
 * For each game: open its page on foony.com with ?instantJoin=true, which makes the page create a
 * private room and enter it, start it against bots from that room's lobby, tap around
 * the game area like a player, save screenshots, and record what went wrong (page errors, the
 * crash screen, sideways scroll, a game that never opened a room, a seat lost before the first
 * tap). Cue games also take one real shot with the Space key. Foon-o plays five real turns instead
 * of the taps: a card from the hand, or a draw from the deck. Then leave through the back link and
 * confirm the forfeit prompt, as a player would.
 *
 * Why plain WebDriver and not Playwright: Playwright's "webkit" is its own WebKit build on its own
 * engine settings, not Safari, and it cannot drive the iOS Simulator. safaridriver drives the
 * real Safari that ships with macOS and with each iOS Simulator runtime.
 *
 * iOS Simulator input: safaridriver's touch input arrives broken there. A WebDriver click delivers
 * the finger going down but never coming up, and a touch action arrives only when the next input
 * pushes it through (checked 2026-10-04 on iOS 18.6 and 26.2, with a test button that logged every
 * event). Even mouse actions leave fingers down at mixed-up places, and on iOS 26.2 phones Safari
 * read that as a gesture and loaded the page fresh in the middle of a game. So in the simulator the
 * script uses no WebDriver input at all: buttons are pressed with element.click(), and a tap is a
 * clean touch, pointer and mouse sequence sent from JS at that point. Those events are marked as
 * coming from a script (isTrusted false), which Foony's handlers accept. Mac Safari uses real
 * WebDriver input.
 *
 * Ads: a test tap on an ad is an invalid click on Foony's ad account. So every page opens with the
 * site's own ?noads=true, the workflow blocks the ad servers on the machine, and the check ends at once
 * when a press opens a new tab (driver.mjs). Every tap also first checks what is under the point and skips frames, ad slots and links
 * that leave the site. Buttons are only ever pressed by their exact text.
 *
 * Real players: the script never presses the game menu's Play Bots, Quick Play or Play Online.
 * For some players Play Bots makes a PUBLIC room in one press, and Quick Play matches real people.
 * The lobby's Play Bots and Start Game start the script's own private room, and they are pressed
 * only while the page is still in that room, so a lost room never leads to the game menu.
 *
 * Limit: WebDriver cannot run a script before the page's own scripts, so errors thrown while a page
 * loads (before the error hook goes in) are not seen.
 *
 * Env:
 *   WEBDRIVER_URL   WebDriver server. Default http://localhost:4444.
 *   SIMULATOR_UDID  iOS Simulator to drive (from `xcrun simctl list`). Unset means Mac Safari.
 *   CAPABILITIES    JSON capabilities that replace the Safari ones, e.g. to try the script with
 *                   chromedriver: '{"browserName":"chrome"}'.
 *   GAMES           "all" (default: every game linked from foony.com/games) or slugs, e.g. "chess,ludo".
 *   BASE_URL        Default https://foony.com.
 *   OUT_DIR         Where results.jsonl, summary.md and screenshots go. Default ./safari-results.
 *   TARGET          Name for this browser in the results, e.g. "iPhone 16". Default "safari".
 *
 * Exits 1 when a game crashed the page, showed the crash screen, scrolled sideways, never opened a
 * room, dropped the player before the first tap, got no answer to its shot, or had a Foon-o tap
 * that did not play or draw a card. Page errors alone
 * are listed in the summary but do not fail the run.
 */
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {FULLSCREEN_AD_HASH, HOOK_SCRIPT, closePrivacyBox, endFrozenSafari, saveFrozenReport, sleep, startSession} from './driver.mjs';

const BASE_URL = process.env.BASE_URL ?? 'https://foony.com';
const OUT_DIR = path.resolve(process.env.OUT_DIR ?? 'safari-results');
const TARGET = process.env.TARGET ?? 'safari';
const SHOTS_DIR = path.join(OUT_DIR, 'shots', TARGET.replace(/[^A-Za-z0-9.-]+/g, '_'));
const RESULTS_FILE = path.join(OUT_DIR, 'results.jsonl');
/** A room drops a player 15 s after they leave. The next game starts after that, so the old room can't clear the new room's status. */
const ROOM_DROP_WAIT_MS = 17_000;
/** Games played with a cue, where the Space key takes a shot. */
const CUE_GAME_SLUGS = /pool|snooker/;
/** How long the server gets to answer a shot before it counts as lost. The answer takes under a second. */
const SHOT_ANSWER_WAIT_MS = 10_000;
const SHOT_PLAYED = 'shot played';
const SHOT_NOT_SENT = 'no shot sent';
const SHOT_NOT_ANSWERED = `shot sent, no answer from the server in ${SHOT_ANSWER_WAIT_MS / 1000} s`;
/** Foon-o, where the script plays real turns instead of tapping a grid: a card from the hand, or a draw. */
const FOONO_SLUG = 'foono-online-card-game';
/** How many of the player's turns to play in Foon-o. */
const FOONO_TURNS = 5;
/** How long to wait for the player's turn while the bots play theirs. Bots take a few seconds each. */
const FOONO_TURN_WAIT_MS = 60_000;
/** Shown instead of Start Game when a game is in Supporter early access. A guest can't start these. */
const SUPPORTER_ONLY_TEXT = 'Only Supporters can create a room';
/** Stops pressing Back after this many ads in one wait, in case Back does not close one. */
const MAX_ADS_PER_WAIT = 3;
/** Words worth recording when the page shows them after the taps. */
const STATE_WORDS = /no longer in this room|has left\.|won in [^\n]{0,30}|Your turn|Get ready|Click the error to copy it|isn't supported|not supported|Something went wrong|Server is restarting|Reconnecting|Disconnected|Couldn't start a guest session/g;
/**
 * Server refusals that Chromium shows the same way on the same steps (checked 2026-10-04), so
 * they are not Safari bugs. The summary marks them instead of hiding them.
 */
const KNOWN_SHARED_ERRORS = [
  [/Game hasn't started yet/, 'a tap landed in the countdown, Chromium too'],
  [/Bad gameSession/, 'a move was sent while leaving, Chromium too'],
  [/Canvas desync/, 'follows a Paint Job stroke refused in the countdown, Chromium too'],
];

/** What an ad looks like from the page: a frame or one of the ad slots. Taps must never land on one. */
const AD_SELECTOR = 'iframe, ins, [id*="google_ads"], [class*="adsbygoogle"], [data-ad-slot], [id*="Venatus"], [id*="Platform"]';
/** How long a video ad at the game's start gets to end by itself. They run 15 to 60 seconds. */
const VIDEO_AD_WAIT_MS = 100_000;
/** True while an ad covers the middle of the page. */
const AD_COVERS_SCRIPT = `
  const element = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  return Boolean(element && element.closest(arguments[0]));
`;

/**
 * Starts counting the colours each big canvas draws, for 3 seconds. A WebGL canvas can only be read
 * in the frame that drew it, so it looks at many frames and keeps the best count. The timer puts this
 * frame callback after the game's own.
 */
const CANVAS_COLOURS_SCRIPT = `
  const canvases = [...document.querySelectorAll('canvas')].filter((canvas) => canvas.getBoundingClientRect().width > 100 && canvas.getBoundingClientRect().height > 100);
  const small = document.createElement('canvas');
  small.width = small.height = 24;
  const context = small.getContext('2d', {willReadFrequently: true});
  const probe = document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl');
  const info = probe && probe.getExtension('WEBGL_debug_renderer_info');
  window.__safariSweepCanvases = {gpu: probe ? String(probe.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : probe.RENDERER)) : 'no WebGL', colours: canvases.map(() => 0)};
  const endAt = performance.now() + 3000;
  const look = () => {
    canvases.forEach((canvas, index) => {
      try {
        context.clearRect(0, 0, 24, 24);
        context.drawImage(canvas, 0, 0, 24, 24);
        const data = context.getImageData(0, 0, 24, 24).data;
        const seen = new Set();
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] > 0) {
            seen.add((data[i] >> 3) + ',' + (data[i + 1] >> 3) + ',' + (data[i + 2] >> 3));
          }
        }
        window.__safariSweepCanvases.colours[index] = Math.max(window.__safariSweepCanvases.colours[index], seen.size);
      } catch (error) {}
    });
    if (performance.now() < endAt) {
      setTimeout(() => requestAnimationFrame(look), 50);
    }
  };
  setTimeout(() => requestAnimationFrame(look), 0);
  return true;
`;

/** What the page shows: room words, crash screen, canvases and sideways scroll. */
const SUMMARY_SCRIPT = `
  const text = document.body.innerText;
  return {
    path: location.pathname + location.hash,
    words: [...new Set(text.match(new RegExp(arguments[0], 'g')) || [])],
    crashScreen: text.includes('Click the error to copy it'),
    canvases: [...document.querySelectorAll('canvas')].map((canvas) => {
      const rect = canvas.getBoundingClientRect();
      return Math.round(rect.width) + 'x' + Math.round(rect.height);
    }).filter((size) => size !== '0x0'),
    overflowX: document.documentElement.scrollWidth - innerWidth,
    historyCalls: window.__safariSweepHistory ? window.__safariSweepHistory.calls : null,
    historyRefused: window.__safariSweepHistory ? window.__safariSweepHistory.refused : [],
  };
`;

/** Reads the room log (see HOOK_SCRIPT), and whether the page shows the spectator bar. */
const ROOM_SCRIPT = `
  const room = window.__safariSweepRoom || {log: [], counts: {}};
  const count = (pattern) => Object.keys(room.counts).filter((key) => pattern.test(key)).reduce((sum, key) => sum + room.counts[key], 0);
  return {
    isSpectating: /Spectating \\d+ player/.test(document.body.innerText),
    log: room.log,
    shotsSent: count(/ sent [A-Z]+_SHOOT$/),
    shotAnswers: count(/^shot answered$/),
  };
`;

/**
 * What the Foon-o player can do now: the cards they can play, each with a point where a tap lands
 * on that card and not on the card over it, and a point on the draw deck when it can be drawn. A
 * card that can't be played has its pictures dimmed to half brightness. The deck is in the bottom
 * right corner of a square table, and in the middle above the hand on a tall (phone) table.
 */
const FOONO_TURN_SCRIPT = `
  const isBright = (element) => !/brightness\\(0\\.5\\)/.test((element.querySelector('img') || {style: {}}).style.filter || '');
  const isHit = (element, x, y) => element.contains(document.elementFromPoint(x, y));
  const cards = [...document.querySelectorAll('div[class*="brightness-[1.001]"]')];
  const lefts = cards.map((card) => card.getBoundingClientRect().x).sort((left, right) => left - right);
  const playable = [];
  for (const card of cards.filter(isBright)) {
    const rect = card.getBoundingClientRect();
    // The next card covers this one's right side, so aim at the strip it leaves open.
    const next = lefts.find((left) => left > rect.x + 1);
    const openWidth = Math.min(rect.width, next === undefined ? rect.width : next - rect.x);
    const x = Math.round(rect.x + openWidth / 2);
    const y = Math.round(rect.y + rect.height * 0.3);
    if (isHit(card, x, y)) {
      playable.push({x, y, id: card.getAttribute('data-hand-card-id'), isWild: /gray_card/.test((card.querySelector('img') || {}).src || '')});
    }
  }
  const deck = [...document.querySelectorAll('div[class*="left-[calc(85%-8px)]"], div[class*="left-[42.5%]"]')]
    .find((element) => String(element.className).includes('z-10') && element.querySelector('img'));
  let deckPoint = null;
  if (deck && isBright(deck)) {
    const rect = deck.getBoundingClientRect();
    const x = Math.round(rect.x + Math.min(rect.width, innerWidth - rect.x) / 2);
    // Only the part on the screen can be tapped, and the hand can cover the deck's top.
    for (const share of [0.5, 0.75, 0.25]) {
      const y = Math.round(rect.y + (Math.min(rect.bottom, innerHeight) - rect.y) * share);
      if (isHit(deck, x, y)) {
        deckPoint = {x, y};
        break;
      }
    }
  }
  const red = document.querySelector('[role="dialog"] button[aria-label="red"]');
  const redRect = red && red.getBoundingClientRect();
  return {
    handCount: cards.length,
    // Each hand card keeps its own id while it is in the hand, so a play or a draw shows up even when
    // the bots' moves change the number of cards before the next read.
    handIds: cards.map((card) => card.getAttribute('data-hand-card-id')),
    playable,
    deck: deckPoint,
    // The red wedge is the top quarter of the colour picker's diamond.
    red: redRect ? {x: Math.round(redRect.x + redRect.width / 2), y: Math.round(redRect.y + redRect.height / 4)} : null,
    hasEnded: /You won|You lost|Play Again|Rematch/.test(document.body.innerText),
  };
`;

mkdirSync(SHOTS_DIR, {recursive: true});
const session = await startSession({target: TARGET, shotsDir: SHOTS_DIR});
console.log(`[safari-games] ${TARGET}: ${session.browser}`);
const results = [];
try {
  const slugs = (process.env.GAMES ?? 'all') === 'all' ? await readLiveSlugs() : process.env.GAMES.split(',').map((slug) => slug.trim()).filter(Boolean);
  console.log(`[safari-games] ${TARGET}: ${slugs.length} games: ${slugs.join(' ')}`);
  for (const slug of slugs) {
    const result = await playGame(slug).catch((error) => ({slug, failed: String(error.message).split('\n')[0].slice(0, 300)}));
    Object.assign(result, {target: TARGET, browser: session.browser});
    results.push(result);
    appendFileSync(RESULTS_FILE, JSON.stringify(result) + '\n');
    console.log(`[safari-games] ${TARGET} ${slug}: ${describeProblems(result).join('; ') || 'ok'}`);
    if (result.sessionLost) {
      await saveFrozenReport(SHOTS_DIR, slug);
      await endFrozenSafari();
      try {
        await session.restart();
      } catch (error) {
        // safaridriver keeps the stuck session paired with Safari, so no new session can start.
        console.log(`[safari-games] ${TARGET}: could not start a new Safari session, skipping the other games: ${error.message}`);
        results.push({slug: 'the remaining games', failed: `not run, Safari stayed stuck: ${error.message.slice(0, 200)}`, target: TARGET, browser: session.browser});
        break;
      }
    }
  }
} finally {
  await session.stop();
}
const summary = buildSummary(results);
writeFileSync(path.join(OUT_DIR, `summary-${path.basename(SHOTS_DIR)}.md`), summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
process.exit(results.some((result) => describeProblems(result).length > 0) ? 1 : 0);

/** Starts one game against bots, taps around, takes screenshots, sums up the page, and leaves. */
async function playGame(slug) {
  const result = {slug};
  const startedAt = performance.now();
  try {
    // The page waits for the guest login, then creates a private room and enters it.
    await session.go(`${BASE_URL}/games/${slug}?instantJoin=true`);
    await session.run(HOOK_SCRIPT);
    result.closedPrivacyBox = await closePrivacyBox(session);
    result.roomSeconds = await waitForRoom(45_000);
    if (result.roomSeconds == null) {
      result.supporterOnly = (await session.run('return document.body.innerText')).includes(SUPPORTER_ONLY_TEXT);
      await session.saveShot(`${slug}-landing`);
      return finish(result, startedAt);
    }
    const roomHash = await session.run('return location.hash');
    await sleep(4_000);
    await session.saveShot(`${slug}-lobby`);
    // The lobby's Play Bots opens the bot settings, whose Start Game starts this room. Solo games
    // show Start Game in the lobby itself, so the dialog is optional.
    result.opened = await pressInOwnRoom(roomHash, /^(Play Bots|Start Game)$/i);
    await sleep(1_500);
    if (result.opened && (await findButton(/^Start Game$/i, '[role="dialog"]'))) {
      await pressInOwnRoom(roomHash, /^Start Game$/i, '[role="dialog"]');
    }
    result.closedAds = await waitClosingAds(slug, 8_000);
    // The privacy box often loads after the first try, so try again before the screenshot and taps.
    result.closedPrivacyBox ||= await closePrivacyBox(session);
    result.adSeconds = await waitForVideoAd();
    await session.saveShot(`${slug}-start`);
    // A player who is a spectator here lost their seat with no input at all: the room dropped them
    // while their page was still opening it.
    result.lostSeatBeforeTaps = (await session.run(ROOM_SCRIPT)).isSpectating;
    if (slug === FOONO_SLUG && !result.lostSeatBeforeTaps) {
      result.foonoTurns = await playFoonoTurns();
      result.taps = `${result.foonoTurns.length} turns`;
    } else {
      const taps = await tapAround();
      result.taps = taps.summary;
      result.leftRoomOnTap = taps.leftRoomOnTap;
    }
    if (CUE_GAME_SLUGS.test(slug) && !result.lostSeatBeforeTaps) {
      result.shot = await shootWithSpace();
    }
    result.closedAds += await waitClosingAds(slug, 4_000);
    const room = await session.run(ROOM_SCRIPT);
    result.roomLog = room.log;
    result.firstPingSeconds = readFirstPingSeconds(room.log);
    Object.assign(result, await session.run(SUMMARY_SCRIPT, STATE_WORDS.source));
    await session.run(CANVAS_COLOURS_SCRIPT);
    await sleep(3_500);
    Object.assign(result, await session.run('return {gpu: window.__safariSweepCanvases.gpu, canvasColours: window.__safariSweepCanvases.colours};'));
    await session.saveShot(slug);
    result.left = await leaveGame(slug);
    // Leaving can show an ad too. Loading the next game under it let the ad's own Back, when the
    // load closed it, send Safari back to this game's page (iPhone 17e, iOS 26.5).
    result.closedAds += await waitClosingAds(`${slug}-leave`, ROOM_DROP_WAIT_MS);
  } catch (error) {
    // Safari's page or the whole session died: record it, and the caller starts a new session.
    if (/invalid session id|no such window|session.*(deleted|terminated|not created)|ECONNREFUSED|fetch failed|stuck/i.test(String(error.message))) {
      result.sessionLost = String(error.message).split('\n')[0].slice(0, 300);
      return finish(result, startedAt);
    }
    throw error;
  }
  return finish(result, startedAt);
}

/**
 * Waits `ms`, and closes Google's full-screen ad with Back whenever it shows, as a player can.
 * Foony asks for one when a game starts (not in a new player's first games), and the game starts
 * only once it ends. It can ask for one when a player leaves a game too. It covers the whole page, so every tap would land on the ad, and the taps skip
 * ads. The first time, it saves a screenshot of the ad. After an ad the wait starts again, so the
 * game gets the full `ms` to start. Returns how many ads it closed.
 */
async function waitClosingAds(slug, ms) {
  let closed = 0;
  let endAt = performance.now() + ms;
  while (performance.now() < endAt) {
    // Back closes the ad only while its entry is the current one. On any other entry Back would
    // leave the room, so the hash is checked right before.
    if (closed < MAX_ADS_PER_WAIT && (await session.run('return location.hash')) === FULLSCREEN_AD_HASH) {
      if (closed === 0) {
        await session.saveShot(`${slug}-ad`);
      }
      await session.run(`if (location.hash === arguments[0]) { history.back(); } return true;`, FULLSCREEN_AD_HASH);
      closed++;
      endAt = performance.now() + ms;
    }
    await sleep(500);
  }
  return closed;
}

/**
 * Waits for a video ad that covers the game to end by itself, as a player who doesn't press Skip.
 * Returns the seconds it took, or 0 when there was none. Under the ad no tap reaches the game.
 */
async function waitForVideoAd() {
  const startedAt = performance.now();
  if (!(await session.run(AD_COVERS_SCRIPT, AD_SELECTOR))) {
    return 0;
  }
  while (performance.now() - startedAt < VIDEO_AD_WAIT_MS && (await session.run(AD_COVERS_SCRIPT, AD_SELECTOR))) {
    await sleep(1_000);
  }
  // The game starts once the ad is gone, some after a countdown.
  await sleep(6_000);
  return Math.round((performance.now() - startedAt) / 1000);
}

async function finish(result, startedAt) {
  if (!result.sessionLost) {
    result.errors = await session.run('return (window.__safariSweepErrors || []).splice(0)').catch(() => []);
  }
  result.seconds = Math.round((performance.now() - startedAt) / 1000);
  return result;
}

/**
 * Takes one real shot in a cue game with the Space key, as a keyboard player does, and waits for
 * the server to play it. Returns what happened. No shot goes out when it is not this player's turn.
 */
async function shootWithSpace() {
  const before = await session.run(ROOM_SCRIPT);
  await session.run(`
    for (const type of ['keydown', 'keyup']) {
      document.body.dispatchEvent(new KeyboardEvent(type, {key: ' ', code: 'Space', bubbles: true, cancelable: true, view: window}));
    }
    return true;
  `);
  let after = before;
  const endAt = performance.now() + SHOT_ANSWER_WAIT_MS;
  while (performance.now() < endAt && !(after.shotsSent > before.shotsSent && after.shotAnswers > before.shotAnswers)) {
    await sleep(500);
    after = await session.run(ROOM_SCRIPT);
  }
  if (after.shotsSent === before.shotsSent) {
    return SHOT_NOT_SENT;
  }
  if (after.shotAnswers === before.shotAnswers) {
    return SHOT_NOT_ANSWERED;
  }
  // Let the balls roll, so the last screenshot shows the table after the shot.
  await sleep(8_000);
  return SHOT_PLAYED;
}

/**
 * Plays the player's next Foon-o turns like a player: taps a card that can be played (a wild first,
 * then red in the colour picker), or taps the deck when nothing can be played. Returns one line per
 * turn. A line with "did nothing" means the tap did not change the hand, which is a bug.
 */
async function playFoonoTurns() {
  const turns = [];
  for (let turnIndex = 0; turnIndex < FOONO_TURNS; turnIndex++) {
    let turn = await session.run(FOONO_TURN_SCRIPT);
    const endAt = performance.now() + FOONO_TURN_WAIT_MS;
    while (!turn.playable.length && !turn.deck && !turn.hasEnded && performance.now() < endAt) {
      await sleep(500);
      turn = await session.run(FOONO_TURN_SCRIPT);
    }
    if (turn.hasEnded) {
      turns.push('the game ended');
      break;
    }
    if (!turn.playable.length && !turn.deck) {
      turns.push(`never my turn in ${FOONO_TURN_WAIT_MS / 1000} s`);
      break;
    }
    const card = turn.playable.find((each) => each.isWild) ?? turn.playable[0];
    if (card) {
      await session.tap(card.x, card.y);
      await sleep(800);
      let after = await session.run(FOONO_TURN_SCRIPT);
      if (after.red) {
        await session.tap(after.red.x, after.red.y);
        await sleep(800);
        after = await session.run(FOONO_TURN_SCRIPT);
      }
      // The simulator's big screens are slow to drive, and a bot's draw card can change the hand
      // between the tap and this read. So the tapped card leaving the hand is what counts.
      const didPlay = card.id ? !after.handIds.includes(card.id) : after.handCount === turn.handCount - 1;
      turns.push(didPlay ? (card.isWild ? 'played a wild' : 'played a card') : `a tap on a card did nothing (hand ${turn.handCount} -> ${after.handCount})`);
    } else {
      await session.tap(turn.deck.x, turn.deck.y);
      await sleep(1_500);
      const after = await session.run(FOONO_TURN_SCRIPT);
      // Any change counts: picking up a draw stack can also take cards away (a draw card can be -1).
      const didDraw = after.handIds.join() !== turn.handIds.join();
      turns.push(didDraw ? 'drew a card' : `a tap on the deck did nothing (hand ${turn.handCount} -> ${after.handCount})`);
    }
    if (turnIndex < 2) {
      await session.saveShot(`${FOONO_SLUG}-turn${turnIndex + 1}`);
    }
    // The bots play next. Without the wait, the next read can still be this turn.
    await sleep(1_500);
  }
  return turns;
}

/** Returns how many seconds after the page opened the room its first PING_ROOM or JOIN_ROOM went out, or null. */
function readFirstPingSeconds(roomLog) {
  const secondsOf = (pattern) => {
    const line = roomLog.find((entry) => pattern.test(entry));
    return line ? Number(line.split(' ')[0]) : null;
  };
  const openedAt = secondsOf(/the page opened the room/);
  const pingAt = secondsOf(/ sent (PING_ROOM|JOIN_ROOM)$/);
  return openedAt == null || pingAt == null ? null : Math.round((pingAt - openedAt) * 10) / 10;
}

/** Reads the game slugs linked from the live /games page, so new games are tested without a list here. */
async function readLiveSlugs() {
  await session.go(`${BASE_URL}/games`);
  await sleep(6_000);
  for (let i = 0; i < 10; i++) {
    await session.run('scrollBy(0, 3000); return true;');
    await sleep(400);
  }
  return session.run(`return [...new Set([...document.querySelectorAll('a[href^="/games/"]')]
    .map((anchor) => anchor.getAttribute('href').split(/[?#]/)[0].split('/')[2]).filter(Boolean))];`);
}

/** Waits until the page is in a room (#r= in the URL). Returns how many seconds that took, or null. */
async function waitForRoom(timeoutMs) {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMs) {
    if ((await session.run('return location.hash')).includes('r=')) {
      return Math.round((performance.now() - startedAt) / 100) / 10;
    }
    await sleep(250);
  }
  return null;
}

/**
 * Taps a 3x3 grid over the biggest canvas, or over the middle of the screen when the game has no
 * canvas. Skips any point over a frame, an ad slot, a link off the site, or a control that leaves
 * the game, and cancels the forfeit prompt if a tap opened it.
 */
async function tapAround() {
  const points = await session.run(`
    const canvases = [...document.querySelectorAll('canvas')].map((canvas) => canvas.getBoundingClientRect()).filter((rect) => rect.width > 50 && rect.height > 50);
    canvases.sort((left, right) => right.width * right.height - left.width * left.height);
    const rect = canvases[0];
    const top = rect ? Math.max(rect.top, innerHeight * 0.15) : innerHeight * 0.25;
    const bottom = rect ? Math.min(rect.bottom, innerHeight * 0.85) : innerHeight * 0.75;
    const left = rect ? Math.max(rect.left, 0) : innerWidth * 0.15;
    const right = rect ? Math.min(rect.right, innerWidth) : innerWidth * 0.85;
    const points = [];
    for (const yFraction of [0.25, 0.5, 0.75]) {
      for (const xFraction of [0.25, 0.5, 0.75]) {
        points.push({x: Math.round(left + (right - left) * xFraction), y: Math.round(top + (bottom - top) * yFraction)});
      }
    }
    return {kind: rect ? 'canvas' : 'screen', points};
  `);
  let count = 0;
  const wasInRoom = (await session.run('return location.hash')).includes('r=');
  for (const point of points.points) {
    const target = await session.run(`
      const element = document.elementFromPoint(arguments[0], arguments[1]);
      if (!element) {
        return 'nothing';
      }
      const control = element.closest('a, button, [role=button]');
      const named = control || element;
      return (named.tagName.toLowerCase() + ' ' + ((named.innerText || '').trim().slice(0, 30) || named.getAttribute('aria-label') || named.getAttribute('href') || named.className || '')).slice(0, 80);
    `, point.x, point.y);
    const isSafe = await session.run(`
      const element = document.elementFromPoint(arguments[0], arguments[1]);
      if (!element || element.closest(arguments[2])) {
        return false;
      }
      const link = element.closest('a[href]');
      if (link && new URL(link.href, location.href).origin !== location.origin) {
        return false;
      }
      const control = element.closest('a, button, [role=button], input, textarea');
      return !control || !/leave|back|resign|quit|exit|forfeit|home|chat|menu|report|share|invite|log in|sign up/i.test(
        (control.innerText || '') + ' ' + (control.getAttribute('aria-label') || '') + ' ' + (control.getAttribute('title') || '') + ' ' + (control.getAttribute('href') || ''));
    `, point.x, point.y, AD_SELECTOR);
    if (!isSafe) {
      continue;
    }
    await session.tap(point.x, point.y);
    count++;
    await sleep(700);
    if ((await session.run('return document.body.innerText')).includes('want to forfeit')) {
      await pressButton(/^Cancel$/i);
    }
    if (wasInRoom && !(await session.run('return location.hash')).includes('r=')) {
      // Stop here, so the report names the tap that took the player out of the game.
      const how = await session.run(`
        if (window.__safariSweepErrors) {
          return 'same page: ' + (window.__safariSweepNavigations.slice(-3).join(' | ') || 'no history calls');
        }
        let note = null;
        try {
          note = sessionStorage.getItem('__safariSweepPagehide');
        } catch (error) {}
        const type = (performance.getEntriesByType('navigation')[0] || {}).type;
        let inputs = '';
        try {
          inputs = JSON.parse(sessionStorage.getItem('__safariSweepInputs') || '[]').slice(-6).join(' | ');
        } catch (error) {}
        return 'a new page loaded (' + type + '), ' + (note ? 'the old page closed normally at ' + note : 'the old page closed without a pagehide event, as when its process crashes') + '; last inputs: ' + (inputs || 'none');
      `);
      return {summary: `${count} on ${points.kind}`, leftRoomOnTap: `tap ${count} at ${point.x},${point.y} on ${target}; ${how}`};
    }
  }
  return {summary: `${count} on ${points.kind}`};
}

/** Leaves through the in-app back link (as a player would) and confirms the forfeit prompt. */
async function leaveGame(slug) {
  const didClick = await session.run(`
    const link = [...document.querySelectorAll('a')].find((anchor) => anchor.getAttribute('href') === arguments[0] && anchor.getBoundingClientRect().width > 0);
    if (link) {
      link.click();
    }
    return Boolean(link);
  `, `/games/${slug}`);
  await sleep(1_500);
  const didConfirm = await pressButton(/^Yes, Please$/i);
  await sleep(1_500);
  return {backLink: didClick, confirmed: didConfirm};
}

/**
 * The first visible button or link inside `scope` whose whole text (or aria-label) matches
 * `pattern`, scrolled into view, or null. Never one inside a link to a room: the home page's room
 * cards open real players' rooms.
 */
function findButton(pattern, scope = 'body') {
  return session.run(`
    const wanted = new RegExp(arguments[0], arguments[1]);
    const match = [...document.querySelectorAll(arguments[2] + ' button, ' + arguments[2] + ' a, ' + arguments[2] + ' [role=button]')].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && wanted.test((candidate.innerText || candidate.getAttribute('aria-label') || '').trim())
        && !candidate.closest('a[href*="#r="], a[href^="/r/"], a[href*="roomId="]');
    });
    if (!match) {
      return null;
    }
    match.scrollIntoView({block: 'center'});
    return match;
  `, pattern.source, pattern.flags, scope);
}

/** Presses the button matching `pattern` through WebDriver, like a finger or mouse. Returns false when there is none. */
async function pressButton(pattern, scope) {
  const element = await findButton(pattern, scope);
  if (!element) {
    return false;
  }
  await session.click(element);
  return true;
}

/**
 * Presses the button matching `pattern` only while the page is still in the room `roomHash`
 * (e.g. "#r=ab12cd34"). Outside it, the same words are the game menu's buttons, and its Play Bots
 * can make a public room. Returns false when the page left the room or has no such button.
 */
async function pressInOwnRoom(roomHash, pattern, scope) {
  if ((await session.run('return location.hash')) !== roomHash) {
    return false;
  }
  return pressButton(pattern, scope);
}

/** Lists what looks broken in one game's result. Empty means the game worked. */
function describeProblems(result) {
  const problems = [];
  if (result.failed) {
    problems.push(`script failed: ${result.failed}`);
  }
  if (result.sessionLost) {
    problems.push(`Safari crashed or closed: ${result.sessionLost}`);
  }
  if (result.crashScreen) {
    problems.push('crash screen');
  }
  if ((result.historyRefused ?? []).length > 0) {
    problems.push(`Safari refused a history call (Foony's router then reloads the page): ${result.historyRefused[0]}`);
  }
  if (result.overflowX > 0) {
    problems.push(`page scrolls sideways by ${result.overflowX}px`);
  }
  if (result.lostSeatBeforeTaps) {
    const cause = (result.roomLog ?? []).find((entry) => entry.includes('cause:'));
    problems.push(`the player lost their seat before any tap (${cause ?? 'the room log has no cause'})`);
  }
  if (result.shot === SHOT_NOT_ANSWERED) {
    problems.push(result.shot);
  }
  if (/^0 on /.test(result.taps ?? '')) {
    problems.push('not checked: something covered the game, so no tap reached it');
  }
  const failedTurn = (result.foonoTurns ?? []).find((turn) => /did nothing|never my turn/.test(turn));
  if (failedTurn) {
    problems.push(`Foon-o: ${failedTurn}`);
  }
  if (!result.failed && !result.sessionLost && !result.supporterOnly) {
    if (result.roomSeconds == null) {
      problems.push('never opened a room');
    } else if (!result.opened) {
      problems.push('no Play Bots or Start Game button in the lobby');
    } else if (result.path === FULLSCREEN_AD_HASH || (result.path ?? '').endsWith(FULLSCREEN_AD_HASH)) {
      problems.push(`a full-screen ad still covered the game after ${result.closedAds} presses of Back`);
    } else if (result.path && !result.path.includes('r=')) {
      problems.push(`left the room during the test${result.leftRoomOnTap ? ` (${result.leftRoomOnTap})` : ''}`);
    }
  }
  return problems;
}

/** Builds the markdown summary: one row per game, then every page error with known ones marked. */
function buildSummary(gameResults) {
  const lines = [`## ${TARGET} (${session.browser})`, '', '| Game | Result | Room | First ping | Taps | Shot | Canvas colours | History calls | Errors |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const result of gameResults) {
    const problems = describeProblems(result);
    const outcome = problems.length > 0 ? `❌ ${problems.join('; ')}` : result.supporterOnly ? 'Supporter only (guest can\'t start)' : '✅ ok';
    lines.push(`| ${result.slug} | ${outcome} | ${result.roomSeconds == null ? '-' : result.roomSeconds + ' s'} | ${result.firstPingSeconds == null ? '-' : result.firstPingSeconds + ' s'} | ${result.taps ?? '-'}${result.closedAds ? ` (after ${result.closedAds} full-screen ad${result.closedAds > 1 ? 's' : ''})` : ''} | ${result.shot ?? '-'} | ${result.canvasColours?.join(', ') || '-'} | ${result.historyCalls ?? '-'} | ${(result.errors ?? []).length} |`);
  }
  for (const result of gameResults.filter((game) => game.foonoTurns)) {
    lines.push('', `### Foon-o turns`, ...result.foonoTurns.map((turn, index) => `${index + 1}. ${turn}`));
  }
  for (const result of gameResults.filter((game) => game.lostSeatBeforeTaps)) {
    lines.push('', `### Room log of the lost seat in ${result.slug}`, ...(result.roomLog ?? []).map((entry) => `- ${entry}`));
  }
  const errorLines = gameResults.flatMap((result) => (result.errors ?? []).map((error) => {
    const known = KNOWN_SHARED_ERRORS.find(([pattern]) => pattern.test(error));
    return `- ${result.slug}: \`${error.split('\n')[0].slice(0, 200).replaceAll('`', "'")}\`${known ? ` (known: ${known[1]})` : ''}`;
  }));
  if (errorLines.length > 0) {
    lines.push('', '### Page errors', ...errorLines);
  }
  return lines.join('\n') + '\n\n';
}
