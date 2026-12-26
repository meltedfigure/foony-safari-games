#!/usr/bin/env node
/**
 * Plays the games only Supporters can start (Carom Billiards and Foony Brawl) in a real browser on
 * GitHub's Mac machines. Run by .github/workflows/safari-games.yml when its "probe" input is
 * "supporter". sweep.mjs plays the games a guest can start. It also opens two map editors, whose
 * hover hints must name the Mac's Cmd key, and takes back an edit with Cmd+Z.
 *
 * It uses the site's component viewer, which runs the real game code with a made-up room. So no real
 * room opens, no player is in it, and nothing reaches the server. A viewer address answers 404 when
 * opened directly, so the check loads the home page and switches to it inside the page.
 *
 * Env: WEBDRIVER_URL, CAPABILITIES, BASE_URL, OUT_DIR and TARGET as in sweep.mjs. Not for the iOS Simulator.
 *
 * Exits 1 when a game does not draw or does not react.
 */
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {HOOK_SCRIPT, closePrivacyBox, sleep, startSession} from './driver.mjs';

const BASE_URL = process.env.BASE_URL ?? 'https://foony.com';
const OUT_DIR = path.resolve(process.env.OUT_DIR ?? 'safari-results');
const TARGET = process.env.TARGET ?? 'safari';
const SHOTS_DIR = path.join(OUT_DIR, 'shots');
/** How long the guest login, or a game's first picture, gets. */
const STEP_WAIT_MS = 60_000;
/** How long a game gets to load its pictures and pass its countdown after its canvas shows. */
const GAME_SETTLE_MS = 10_000;
/** How long the balls get to stop. */
const ROLL_MS = 12_000;

const PAGE_SCRIPT = `
  const canvas = document.querySelector('canvas');
  const rect = canvas ? canvas.getBoundingClientRect() : null;
  return {
    text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 400),
    crashScreen: document.body.innerText.includes('Click the error to copy it'),
    canvas: rect && {x: rect.x, y: rect.y, width: rect.width, height: rect.height},
    hasWebgl: Boolean(document.createElement('canvas').getContext('webgl2')),
  };
`;
const FRAMES_SCRIPT = `
  window.__frames = 0;
  const count = () => { window.__frames++; requestAnimationFrame(count); };
  requestAnimationFrame(count);
  return true;
`;

mkdirSync(SHOTS_DIR, {recursive: true});
const session = await startSession({target: TARGET, shotsDir: SHOTS_DIR});
console.log(`[supporter-games] ${TARGET}: ${session.browser}`);
const results = [];
try {
  await record('Carom Billiards', playCarom);
  await record('Foony Brawl, playing', playBrawl);
  await record('Foony Brawl, four bots', watchBrawl);
  await record('Dino-Might map editor', checkMapEditor);
  await record('Hamster Ball Race track editor', checkTrackEditor);
} finally {
  await session.stop();
}
const summary = [
  `## Supporter games in ${TARGET} (${session.browser})`, '', '| Game | Result | Details |', '| --- | --- | --- |',
  ...results.map((result) => `| ${result.name} | ${result.problems.length > 0 ? `❌ ${result.problems.join('; ')}` : '✅ ok'} | ${result.details ?? ''} |`),
  ...results.flatMap((result) => result.errors.map((error) => `\n- ${result.name}: \`${error.split('\n')[0].slice(0, 200).replaceAll('`', "'")}\``)),
].join('\n') + '\n\n';
writeFileSync(path.join(OUT_DIR, 'supporter.md'), summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
console.log(summary);
process.exit(results.some((result) => result.problems.length > 0) ? 1 : 0);

/** Runs one check, adds the page errors, and keeps going when the check itself throws. */
async function record(name, check) {
  let result;
  try {
    result = await check();
  } catch (error) {
    result = {problems: [`script failed: ${String(error.message).split('\n')[0].slice(0, 300)}`]};
  }
  const errors = await session.run('return (window.__safariSweepErrors || []).splice(0)').catch(() => []);
  results.push({name, ...result, errors});
}

/** Aims with the mouse, pulls back and lets go. The cushion counter shows only once a shot rolls. */
async function playCarom() {
  const {canvas, hasWebgl} = await openGame('games-threecushion-ThreeCushion.stories.tsx?story=MidGame');
  await session.saveShot('carom-1-before');
  const at = (x, y) => ({x: Math.round(canvas.x + canvas.width * x), y: Math.round(canvas.y + canvas.height * y)});
  const move = (point, duration) => ({type: 'pointerMove', origin: 'viewport', duration, ...point});
  await session.perform([{
    type: 'pointer', id: 'mouse', parameters: {pointerType: 'mouse'},
    actions: [
      move(at(0.6, 0.42), 0), move(at(0.7, 0.45), 300), {type: 'pause', duration: 800},
      {type: 'pointerDown', button: 0}, move(at(0.55, 0.49), 300), move(at(0.4, 0.53), 300), {type: 'pause', duration: 400}, {type: 'pointerUp', button: 0},
    ],
  }]);
  await sleep(700);
  // Read now: the viewer has no server, so after a while it puts the balls back and the counter goes away.
  const {text} = await session.run(PAGE_SCRIPT);
  await session.saveShot('carom-2-rolling');
  await sleep(ROLL_MS);
  await session.saveShot('carom-3-after');
  return {problems: /cushions/i.test(text) ? [] : ['the shot did not roll'], details: `${hasWebgl ? '3D' : 'flat'} table`};
}

/** Runs to the other fighter (D) and hits it (J), the keys a new player starts with. Its damage number must rise from 0. */
async function playBrawl() {
  await openGame('games-foonybrawl-FoonyBrawl.stories.tsx?story=Fight&idle=1&fighters=juno,pip&items=off');
  await session.saveShot('brawl-1-before');
  const hold = (value, duration) => [{type: 'keyDown', value}, {type: 'pause', duration}, {type: 'keyUp', value}, {type: 'pause', duration: 250}];
  await session.perform([{type: 'key', id: 'keys', actions: hold('d', 650)}]);
  await session.saveShot('brawl-2-ran');
  for (let i = 0; i < 6; i++) {
    await session.perform([{type: 'key', id: 'keys', actions: hold('j', 80)}]);
  }
  await session.saveShot('brawl-3-hits');
  await session.perform([{type: 'key', id: 'keys', actions: [{type: 'keyDown', value: ' '}, {type: 'pause', duration: 120}, {type: 'keyUp', value: ' '}]}]);
  await session.saveShot('brawl-4-jump');
  const damage = await readDamage();
  return {problems: damage.length === 2 && damage.some((percent) => percent > 0) ? [] : ['no hit landed'], details: `damage ${damage.join(' / ')}`};
}

/** Four bots fight for 20 seconds. Damage must rise, and it counts how many pictures a second the game draws. */
async function watchBrawl() {
  await openGame('games-foonybrawl-FoonyBrawl.stories.tsx?story=Fight&demo=1');
  const before = await readDamage();
  await session.run(FRAMES_SCRIPT);
  await sleep(20_000);
  const frames = await session.run('return window.__frames;');
  await session.saveShot('brawl-5-bots');
  const after = await readDamage();
  return {problems: before.join() !== after.join() ? [] : ['the fight stands still'], details: `damage ${before.join(' / ')} then ${after.join(' / ')}, ${Math.round(frames / 20)} frames a second`};
}

/** Paints a tile, takes it back with Cmd+Z, and reads the shortcut hints. Undo is off while there is nothing to take back. */
async function checkMapEditor() {
  await openGame('games-dinomight-Dinomight.stories.tsx?story=WorkshopMapEditor');
  // The tool buttons have small canvases of their own, so the map is the widest one.
  const map = await session.run(`return [...document.querySelectorAll('canvas')].map((canvas) => canvas.getBoundingClientRect()).map(({x, y, width, height}) => ({x, y, width, height})).sort((a, b) => b.width - a.width)[0];`);
  const canUndo = () => session.run(`return !document.querySelector('button[title*="+Z)"]').disabled;`);
  const before = await canUndo();
  // The seventh tile of the top row: plain floor in the new map, which is 15 by 13 tiles.
  const point = {x: Math.round(map.x + map.width * 6.5 / 15), y: Math.round(map.y + map.height * 0.5 / 13)};
  await session.perform([{type: 'pointer', id: 'mouse', parameters: {pointerType: 'mouse'}, actions: [
    {type: 'pointerMove', origin: 'viewport', duration: 0, ...point}, {type: 'pointerDown', button: 0}, {type: 'pause', duration: 80}, {type: 'pointerUp', button: 0},
  ]}]);
  await sleep(500);
  const painted = await canUndo();
  await session.saveShot('map-editor-painted');
  // \uE03D is the Cmd key in WebDriver.
  await session.perform([{type: 'key', id: 'keys', actions: [{type: 'keyDown', value: '\uE03D'}, {type: 'keyDown', value: 'z'}, {type: 'keyUp', value: 'z'}, {type: 'keyUp', value: '\uE03D'}]}]);
  await sleep(500);
  const takenBack = painted && !(await canUndo());
  await session.saveShot('map-editor-undone');
  const hints = await readHints();
  const problems = findHintProblems(hints);
  if (before || !painted) {
    problems.push(`painting a tile did nothing (undo ${before} then ${painted})`);
  } else if (!takenBack) {
    problems.push('Cmd+Z did not take the tile back');
  }
  return {problems, details: `${hints.join(', ')}, Cmd+Z ${takenBack ? 'took the tile back' : 'did nothing'}`};
}

/** Reads the track editor's shortcut hints. */
async function checkTrackEditor() {
  await openGame('games-ballrace-BallRace.stories.tsx?story=TrackEditor');
  await session.saveShot('track-editor');
  const hints = await readHints();
  return {problems: findHintProblems(hints), details: hints.join(', ')};
}

/** The hover hints on screen that name Ctrl or Cmd, e.g. "Undo (Cmd+Z)". */
function readHints() {
  return session.run(`return [...document.querySelectorAll('[title]')].map((element) => element.title).filter((title) => /(Ctrl|Cmd)\\+/.test(title));`);
}

/** A Mac has no Ctrl shortcuts, so every hint must name Cmd. */
function findHintProblems(hints) {
  return hints.length > 0 && hints.every((hint) => hint.includes('Cmd+')) ? [] : [`the hints say ${hints.join(', ') || 'nothing'}`];
}

/** The damage percentages on screen, one per fighter. */
async function readDamage() {
  const {text} = await session.run(PAGE_SCRIPT);
  return [...text.matchAll(/(\d+(?:\.\d+)?)%/g)].map((match) => Number(match[1]));
}

/** Loads the home page, waits for the guest login (it would replace the viewer's made-up player), and switches to the viewer page. */
async function openGame(story) {
  await session.go(BASE_URL + '/');
  await session.run(HOOK_SCRIPT);
  await waitFor(`return [...document.querySelectorAll('button, a')].some((element) => element.getBoundingClientRect().width > 0 && /^(Log In|Sign Up|Log In \\/ Sign Up)$/i.test(element.innerText.trim()));`, 'the home page never finished its guest login');
  await closePrivacyBox(session);
  await sleep(3_000);
  await session.run(`history.pushState(null, '', arguments[0]); dispatchEvent(new PopStateEvent('popstate', {state: null})); return true;`, `/_stories/${story}&noads=true`);
  await waitFor(`return Boolean(document.querySelector('canvas'));`, 'the game never drew');
  await sleep(GAME_SETTLE_MS);
  const state = await session.run(PAGE_SCRIPT);
  if (state.crashScreen) {
    throw new Error('crash screen');
  }
  return state;
}

/** Runs `script` until it returns true. Rejects with `message` after STEP_WAIT_MS. */
async function waitFor(script, message) {
  const endAt = performance.now() + STEP_WAIT_MS;
  while (performance.now() < endAt) {
    if (await session.run(script)) {
      return;
    }
    await sleep(500);
  }
  await session.saveShot(`failed-${results.length + 1}`);
  throw new Error(message);
}
