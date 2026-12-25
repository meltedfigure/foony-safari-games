/**
 * Drives a real browser through its WebDriver server (Apple's safaridriver, chromedriver or
 * geckodriver) for the checks in this repo: sweep.mjs (games) and pages.mjs (the other pages).
 *
 * Env: WEBDRIVER_URL, SIMULATOR_UDID and CAPABILITIES, described at the top of sweep.mjs.
 */
import {execFile, execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';

const WEBDRIVER_URL = process.env.WEBDRIVER_URL ?? 'http://localhost:4444';
const SIMULATOR_UDID = process.env.SIMULATOR_UDID ?? '';
/** W3C WebDriver's key for an element reference inside a JSON value. */
const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
const MAC_WINDOW = {width: 1440, height: 900};
/**
 * A WebDriver command that takes longer than this is treated as stuck. The simulator draws 3D games
 * in software, and one script call during Snooker on an iPad took 86 s. Starting Safari in the iOS
 * Simulator can take minutes, so that gets its own limit. A downloaded iOS version is slower still
 * on its first boot: iOS 15.5 answered on the third try, iOS 17.5 on the sixth, and iOS 16.4 not
 * within ten.
 */
const COMMAND_TIMEOUT_MS = Number(process.env.COMMAND_TIMEOUT_MS ?? 180_000);
const SESSION_START_TIMEOUT_MS = 300_000;
const SESSION_START_ATTEMPTS = 20;
/** Commands slower than this are logged by name, so a slow or stuck step is easy to find. */
const SLOW_COMMAND_MS = 15_000;
/** A command on a Mac that is still running after this gets a report of what Safari is doing, at most SLOW_REPORT_LIMIT per run. */
const SLOW_REPORT_AFTER_MS = 6_000;
const SLOW_REPORT_LIMIT = 6;
/** W3C WebDriver time limits, in ms: a page load that takes longer returns early, and the page keeps loading. */
const DRIVER_TIMEOUTS = {pageLoad: 60_000, script: 30_000, implicit: 0};
/**
 * The hash Google's full-screen ads set while they show, so that Back closes the ad. Foony's router
 * treats it as the same page, so the player stays in their room (client/src/router/History.ts).
 */
export const FULLSCREEN_AD_HASH = '#goog_fullscreen_ad';

/** The exit code when a press opened a new tab, see stopIfTabOpened. */
const TAB_OPENED_EXIT_CODE = 3;

/** Collects errors on the page from now on. A full page load drops it, so it goes in after every load. */
export const HOOK_SCRIPT = `
  if (!window.__safariSweepErrors) {
    window.__safariSweepErrors = [];
    // Clues for "how did the page leave the game": in-app navigation calls, and a note that the old
    // page closed normally. The note goes in sessionStorage so it outlives the page. A crashed page
    // closes without one.
    window.__safariSweepNavigations = [];
    try {
      sessionStorage.removeItem('__safariSweepPagehide');
      sessionStorage.removeItem('__safariSweepInputs');
    } catch (error) {}
    addEventListener('pagehide', () => {
      try {
        sessionStorage.setItem('__safariSweepPagehide', location.pathname + location.hash + '; history calls: ' + (window.__safariSweepNavigations.slice(-3).join(' | ') || 'none'));
      } catch (error) {}
    });
    // What the page and the server said to each other about the room, each line with the seconds
    // since this hook went in. The server seats the player when the game starts and then waits for
    // the page's first PING_ROOM. When a player loses their seat, this shows which side was late,
    // and the server's reason ("cause") for the removal.
    window.__safariSweepRoom = {log: [], counts: {}};
    const hookedAt = performance.now();
    const addRoomLine = (text) => {
      if (window.__safariSweepRoom.log.length < 60) {
        window.__safariSweepRoom.log.push(((performance.now() - hookedAt) / 1000).toFixed(1) + ' s ' + text);
      }
    };
    const noteRoomWords = (kind, data) => {
      if (typeof data !== 'string') {
        return;
      }
      for (const word of new Set(data.match(/QUICK_PLAY|CREATE_ROOM|JOIN_ROOM|PING_ROOM|LEAVE_ROOM|CHANGE_TEAM|[A-Z]+_SHOOT|has left\\.|is spectating|is now spectating|"cause":"[a-z_]+"|"g?\\/shot"/g) || [])) {
        const key = kind + ' ' + word.replaceAll('"', '');
        const count = (window.__safariSweepRoom.counts[key] = (window.__safariSweepRoom.counts[key] || 0) + 1);
        // The first few of each are enough: a ping goes out every 5 s.
        if (count <= 3) {
          addRoomLine(key);
        }
      }
    };
    // The server plays a shot by sending it to everyone in the room, as a binary message of about 60
    // bytes. The small ones (under 30) are cursors and pings. A refusal comes back as "43<id>[...]",
    // with the id the shot went out with ("42<id>["POOL_SHOOT",...").
    let shotId = null;
    let shotAt = 0;
    const noteShot = (data) => {
      const sent = /^42(\\d+)\\["[A-Z]+_SHOOT"/.exec(data);
      if (sent) {
        shotId = sent[1];
        shotAt = performance.now();
        return;
      }
      if (shotId === null) {
        return;
      }
      if (typeof data === 'string') {
        if (data.startsWith('43' + shotId + '[') && data.includes('"message"')) {
          addRoomLine('the server refused the shot: ' + data.slice(0, 200));
          shotId = null;
        }
      } else if ((data.byteLength || data.size) >= 40 && performance.now() - shotAt < 5000) {
        addRoomLine('the server played the shot');
        window.__safariSweepRoom.counts['shot answered'] = (window.__safariSweepRoom.counts['shot answered'] || 0) + 1;
        shotId = null;
      }
    };
    const hookedSockets = new WeakSet();
    const originalSocketSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      // Sockets made before this hook are caught here too, on their next send.
      if (!hookedSockets.has(this)) {
        hookedSockets.add(this);
        this.addEventListener('message', (event) => {
          noteRoomWords('socket got', event.data);
          noteShot(event.data);
        });
      }
      noteRoomWords('socket sent', data);
      noteShot(data);
      return originalSocketSend.apply(this, arguments);
    };
    const originalFetch = window.fetch;
    window.fetch = function (input, init) {
      if (!/\\/call|polling/.test(String((input && input.url) || input))) {
        return originalFetch.apply(this, arguments);
      }
      noteRoomWords('http sent', init && init.body);
      return originalFetch.apply(this, arguments).then((response) => {
        response.clone().text().then((text) => noteRoomWords('http got', text)).catch(() => {});
        return response;
      });
    };
    // Safari throws once a page makes too many history calls in a short time (Chrome drops them
    // quietly), and Foony's router then loads the page fresh. So count every call and note refusals.
    window.__safariSweepHistory = {calls: 0, refused: []};
    for (const name of ['pushState', 'replaceState']) {
      const original = history[name];
      history[name] = function (...args) {
        window.__safariSweepHistory.calls++;
        if (String(args[2]).includes('r=')) {
          addRoomLine('the page opened the room');
        }
        window.__safariSweepNavigations.push(name + ' ' + String(args[2]) + ' from ' + String(new Error().stack).split('\\n').slice(1, 4).join(' < '));
        try {
          return original.apply(this, args);
        } catch (error) {
          window.__safariSweepHistory.refused.push(name + ' refused after ' + window.__safariSweepHistory.calls + ' calls: ' + String(error).slice(0, 150));
          window.__safariSweepNavigations.push('REFUSED ' + name + ': ' + String(error).slice(0, 150));
          throw error;
        }
      };
    }
    addEventListener('popstate', () => window.__safariSweepNavigations.push('popstate (back or forward) to ' + location.pathname + location.hash));
    // The last inputs the page got, kept in sessionStorage so they outlive a page load: which
    // element each landed on, where, and whether the browser made it (isTrusted) or a script did.
    const describe = (element) => {
      if (!element || !element.closest) {
        return String(element);
      }
      const link = element.closest('a');
      const named = element.closest('a, button, [role=button]') || element;
      // className is an object, not a string, on SVG elements.
      return (named.tagName.toLowerCase() + ' ' + ((link && link.getAttribute('href')) || (typeof named.className === 'string' ? named.className : ''))).slice(0, 60);
    };
    for (const type of ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'click']) {
      addEventListener(type, (event) => {
        const point = event.changedTouches ? event.changedTouches[0] : event;
        const inputs = JSON.parse(sessionStorage.getItem('__safariSweepInputs') || '[]').slice(-11);
        inputs.push(type + '@' + Math.round(point.clientX) + ',' + Math.round(point.clientY) + ' on ' + describe(event.target) + (event.isTrusted ? '' : ' (from a script)'));
        try {
          sessionStorage.setItem('__safariSweepInputs', JSON.stringify(inputs));
        } catch (error) {}
      }, true);
    }
    const push = (kind, text) => window.__safariSweepErrors.push(kind + ': ' + String(text).slice(0, 600));
    window.addEventListener('error', (event) => {
      // With capture on, this also hears files that failed to load. Those have no message, only the element.
      if (event.target && event.target !== window) {
        push('failed to load', event.target.src || event.target.href || event.target.tagName);
        return;
      }
      push('error', [event.message, event.filename && event.filename + ':' + event.lineno + ':' + event.colno, event.error && event.error.stack].filter(Boolean).join(' | '));
    }, true);
    window.addEventListener('unhandledrejection', (event) => push('rejection', (event.reason && (event.reason.stack || event.reason.message)) || event.reason));
    const originalError = console.error;
    console.error = function (...args) {
      push('console.error', args.map((arg) => (arg && arg.stack) || (typeof arg === 'object' ? JSON.stringify(arg) : arg)).join(' '));
      return originalError.apply(this, args);
    };
  }
  return true;
`;

/** One clean tap at (x, y), sent from JS: touch, pointer and mouse events, then a click, like Safari on a phone. */
const SYNTHETIC_TAP_SCRIPT = `
  const [x, y] = arguments;
  const target = document.elementFromPoint(x, y);
  if (!target) {
    return false;
  }
  const options = {bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x, screenY: y, button: 0, view: window};
  const pointer = {...options, pointerId: 1, pointerType: 'touch', isPrimary: true, width: 20, height: 20, pressure: 0.5};
  let touch = null;
  try {
    touch = new Touch({identifier: 1, target, clientX: x, clientY: y, screenX: x, screenY: y, pageX: x + scrollX, pageY: y + scrollY});
  } catch (error) {}
  target.dispatchEvent(new PointerEvent('pointerdown', pointer));
  if (touch) {
    target.dispatchEvent(new TouchEvent('touchstart', {...options, touches: [touch], targetTouches: [touch], changedTouches: [touch]}));
  }
  target.dispatchEvent(new PointerEvent('pointerup', {...pointer, pressure: 0}));
  if (touch) {
    target.dispatchEvent(new TouchEvent('touchend', {...options, touches: [], targetTouches: [], changedTouches: [touch]}));
  }
  target.dispatchEvent(new MouseEvent('mousedown', options));
  target.dispatchEvent(new MouseEvent('mouseup', options));
  target.dispatchEvent(new MouseEvent('click', options));
  return true;
`;

/**
 * Starts a WebDriver session for Mac Safari, iOS Simulator Safari, or CAPABILITIES, and returns the
 * calls the checks use. `target` names the browser in the log, and `shotsDir` gets the screenshots.
 */
export async function startSession({target, shotsDir}) {
  slowReportDir = shotsDir;
  const isSimulator = SIMULATOR_UDID !== '' && !process.env.CAPABILITIES;
  const capabilities = process.env.CAPABILITIES
    ? JSON.parse(process.env.CAPABILITIES)
    : isSimulator
      ? {browserName: 'safari', platformName: 'iOS', 'safari:useSimulator': true, 'safari:deviceUDID': SIMULATOR_UDID}
      : {browserName: 'safari', platformName: 'mac'};
  let sessionId = '';
  let browser = '';
  // Mouse input everywhere, also in the iOS Simulator, where touch input arrives broken (see the
  // top of this file). Falls back to a WebDriver element click if the driver refuses pointer actions.
  let canUsePointerActions = true;
  const callSession = (method, route, body) => callDriver(method, `/session/${sessionId}${route}`, body);
  async function open() {
    const value = await openWithRetries();
    sessionId = value.sessionId;
    browser = `${value.capabilities?.browserName ?? '?'} ${value.capabilities?.browserVersion ?? '?'}`;
    await callSession('POST', '/timeouts', DRIVER_TIMEOUTS).catch((error) => console.warn(`[safari-games] could not set the driver time limits: ${error.message}`));
    if (!isSimulator) {
      await callSession('POST', '/window/rect', MAC_WINDOW).catch((error) => console.warn(`[safari-games] could not set the window size: ${error.message}`));
    }
  }
  /**
   * Asks for a session, trying again when Safari is not ready yet. A just-booted iOS Simulator can
   * take longer than safaridriver's own 30 s limit to bring Safari up.
   */
  async function openWithRetries() {
    for (let attempt = 1; ; attempt++) {
      try {
        return await callDriver('POST', '/session', {capabilities: {alwaysMatch: capabilities}});
      } catch (error) {
        if (attempt >= SESSION_START_ATTEMPTS || !/session not created/i.test(error.message)) {
          throw error;
        }
        console.log(`[safari-games] ${target}: Safari session attempt ${attempt} failed, trying again in 15 s: ${error.message.slice(0, 200)}`);
        await sleep(15_000);
      }
    }
  }
  await open();
  const api = {
    get browser() {
      return browser;
    },
    async go(address) {
      const url = withoutAds(address);
      try {
        await callSession('POST', '/url', {url});
      } catch (error) {
        if (!/timeout/i.test(error.message) || /stuck/.test(error.message)) {
          throw error;
        }
        // The page took longer than the page-load limit. It keeps loading, so carry on with it.
        console.log(`[safari-games] ${url} took over ${DRIVER_TIMEOUTS.pageLoad / 1000} s to load, carrying on`);
      }
    },
    run: (script, ...args) => callSession('POST', '/execute/sync', {script, args}),
    /**
     * Saves the page's picture as `name`.png and, on a Mac, a picture of the whole screen as
     * `name`-screen.jpg. The screen is what a person sees: Safari 27.2's own screenshots showed the
     * WebGL and 2D canvas games with an empty table (2026-12-25). A refused picture is logged and
     * does not stop the check: Safari 27.2 refused every one from some point on, cause not known.
     */
    async saveShot(name) {
      if (process.platform === 'darwin' && !isSimulator) {
        try {
          execFileSync('screencapture', ['-x', '-t', 'jpg', path.join(shotsDir, `${name}-screen.jpg`)], {timeout: 20_000});
        } catch (error) {
          console.warn(`[safari-games] ${target}: no picture of the screen for ${name}: ${error.message}`);
        }
      }
      try {
        const base64 = await callSession('GET', '/screenshot');
        writeFileSync(path.join(shotsDir, `${name}.png`), Buffer.from(base64, 'base64'));
      } catch (error) {
        if (!/HTTP 500: unknown error/.test(error.message)) {
          throw error;
        }
        console.warn(`[safari-games] ${target}: no picture of the page for ${name}: ${error.message}`);
      }
    },
    async click(element) {
      // Before the press too: a tab from the press before can open late.
      await stopIfTabOpened();
      await pressElement(element);
      await stopIfTabOpened();
    },
    async tap(x, y) {
      // Before the press too: a tab from the press before can open late.
      await stopIfTabOpened();
      await pressPoint(x, y);
      await stopIfTabOpened();
    },
    /** Plays W3C WebDriver input, e.g. a mouse drag or held keys, then lets go of everything. Not for the iOS Simulator. */
    async perform(actions) {
      await stopIfTabOpened();
      await callSession('POST', '/actions', {actions});
      await callSession('DELETE', '/actions');
      await stopIfTabOpened();
    },
    async restart() {
      await api.stop();
      await open();
      console.log(`[safari-games] ${target}: started a new session after the last one was lost`);
    },
    async stop() {
      await callSession('DELETE', '', undefined).catch((error) => console.warn(`[safari-games] could not close the session: ${error.message}`));
    },
  };

  async function pressElement(element) {
    if (isSimulator) {
      // A WebDriver click in the simulator delivers a press without its release (see the top of
      // this file), so the button never fires.
      await api.run('arguments[0].click(); return true;', element);
      return;
    }
    try {
      await callSession('POST', `/element/${element[ELEMENT_KEY]}/click`, {});
    } catch (error) {
      if (!/intercepted|not interactable/i.test(error.message)) {
        throw error;
      }
      // Something sits over the button (a toast or a dialog edge): press it from JS instead.
      await api.run('arguments[0].click(); return true;', element);
    }
  }

  async function pressPoint(x, y) {
    if (isSimulator) {
      await api.run(SYNTHETIC_TAP_SCRIPT, x, y);
      return;
    }
    if (canUsePointerActions) {
      try {
        await callSession('POST', '/actions', {actions: [{
          type: 'pointer',
          id: 'finger',
          parameters: {pointerType: 'mouse'},
          actions: [
            {type: 'pointerMove', duration: 0, origin: 'viewport', x, y},
            {type: 'pointerDown', button: 0},
            {type: 'pause', duration: 60},
            {type: 'pointerUp', button: 0},
          ],
        }]});
        return;
      } catch (error) {
        if (/invalid session id|no such window/i.test(error.message)) {
          throw error;
        }
        canUsePointerActions = false;
        console.warn(`[safari-games] pointer actions refused, tapping with element clicks from now on: ${error.message.slice(0, 200)}`);
      }
    }
    const element = await api.run('return document.elementFromPoint(arguments[0], arguments[1]);', x, y);
    if (element) {
      await api.click(element);
    }
  }

  /**
   * Ends the whole check when a press opened a new tab. The games never open one, so it is an ad, and
   * every further press could be another invalid click on Foony's ad account. On 2026-12-25 taps
   * opened dozens of advertisers' pages: a video ad covered the game, and the check before each
   * tap did not know it was an ad.
   */
  async function stopIfTabOpened() {
    const tabs = await callSession('GET', '/window/handles');
    if (tabs.length === 1) {
      return;
    }
    console.error(`[safari-games] ${target}: STOPPED THE WHOLE CHECK. A press opened a new tab (${tabs.length} are open), so it probably hit an ad.`);
    await api.saveShot('opened-a-tab').catch((error) => console.warn(`[safari-games] ${target}: no picture of the new tab: ${error.message}`));
    await api.stop();
    process.exit(TAB_OPENED_EXIT_CODE);
  }

  return api;
}

/**
 * Closes Google's "Do Not Sell or Share My Personal Information" box, as a player would. GitHub's
 * machines are in the US, so it shows on every page and covers the bottom game controls on phones.
 * It lives in a shadow root, which document.querySelector can't see into. Returns true when closed.
 */
export function closePrivacyBox(session) {
  return session.run(`
    for (const host of document.querySelectorAll('*')) {
      const root = host.shadowRoot;
      if (!root || !(root.textContent || '').includes('Do Not Sell')) {
        continue;
      }
      const close = [...root.querySelectorAll('button, [role=button]')].find((button) => /close|dismiss/i.test(button.getAttribute('aria-label') || button.textContent || ''));
      if (close) {
        close.click();
        return true;
      }
    }
    return false;
  `);
}

/** The same foony.com address with the site's own switch that turns every ad off. Other addresses stay as they are. */
function withoutAds(address) {
  const url = new URL(address);
  if (url.hostname === 'foony.com' || url.hostname.endsWith('.foony.com')) {
    url.searchParams.set('noads', 'true');
  }
  return url.href;
}

/** Sends one WebDriver command and returns its value. Rejects with the driver's error and message. */
async function callDriver(method, route, body) {
  const timeoutMs = route === '/session' ? SESSION_START_TIMEOUT_MS : COMMAND_TIMEOUT_MS;
  const startedAt = performance.now();
  // Starting Safari is always slow, so that says nothing.
  const slowTimer = route === '/session' ? undefined : setTimeout(saveSlowReport, SLOW_REPORT_AFTER_MS, commandName(route));
  let response;
  try {
    response = await fetch(WEBDRIVER_URL + route, {
      method,
      headers: {'Content-Type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(error.name === 'TimeoutError' ? `${method} ${commandName(route)} got no answer within ${timeoutMs / 1000} s (stuck)` : `${method} ${commandName(route)} failed: ${error.message}`);
  } finally {
    clearTimeout(slowTimer);
  }
  const elapsedMs = performance.now() - startedAt;
  if (elapsedMs > SLOW_COMMAND_MS) {
    console.log(`[safari-games] slow WebDriver command: ${method} ${commandName(route)} took ${Math.round(elapsedMs / 1000)} s`);
  }
  const text = await response.text();
  const value = text ? JSON.parse(text).value : null;
  if (!response.ok) {
    throw new Error(`${method} ${route} answered HTTP ${response.status}: ${value?.error ?? ''} ${value?.message ?? text.slice(0, 300)}`);
  }
  return value;
}

/** Where startSession's caller keeps its screenshots, and how many slow commands got a report so far. */
let slowReportDir;
let slowReportCount = 0;

/** Saves what Safari is doing while `command` has no answer yet. Runs beside the command, and never rejects. */
function saveSlowReport(command) {
  if (!slowReportDir || slowReportCount >= SLOW_REPORT_LIMIT) {
    return;
  }
  slowReportCount++;
  const name = `slow-${slowReportCount}`;
  console.log(`[safari-games] ${command} has no answer after ${SLOW_REPORT_AFTER_MS / 1000} s, saving what Safari is doing to ${name}-frozen.txt`);
  saveFrozenReport(slowReportDir, name).catch((error) => console.warn(`[safari-games] no report for ${name}: ${error.message}`));
}

/** The command part of a WebDriver route, without the session and element ids (e.g. "/element/click"). */
function commandName(route) {
  return route.replace(/^\/session\/[^/]+/, '').replace(/\/element\/[^/]+/, '/element') || '/session';
}

/**
 * Saves what the Mac is busy with to `outDir`/`name`-frozen.txt, for a page that froze or answers
 * slowly: the busiest processes, then three seconds of what Safari's page processes were running
 * (`sample`, all at the same moment). A page stuck in its own code shows JavaScript frames, one that
 * waits on graphics shows GPU calls, and an idle one shows only waiting. Never rejects.
 */
export async function saveFrozenReport(outDir, name) {
  if (process.platform !== 'darwin') {
    return;
  }
  const run = async (command, args) => {
    try {
      return (await promisify(execFile)(command, args, {encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024})).stdout;
    } catch (error) {
      return `${command} failed: ${error.message}\n`;
    }
  };
  const processes = (await run('ps', ['-Aro', 'pid,%cpu,rss,etime,comm'])).split('\n');
  const pages = processes.filter((line) => /com\.apple\.WebKit\.(WebContent|GPU)|MacOS\/Safari$/.test(line)).slice(0, 6);
  const samples = await Promise.all(pages.map((line) => run('sudo', ['sample', line.trim().split(/\s+/)[0], '3', '-mayDie'])));
  const report = [processes.slice(0, 16).join('\n'), ...pages.map((line, index) => `===== ${line.trim()}\n${samples[index].slice(0, 60_000)}`)].join('\n\n');
  writeFileSync(path.join(outDir, `${name}-frozen.txt`), report);
}

/** Ends a frozen Mac Safari, which never closes by itself, so that a new session can start. */
export async function endFrozenSafari() {
  if (process.platform !== 'darwin') {
    return;
  }
  for (const name of ['Safari', 'com.apple.WebKit.WebContent']) {
    try {
      execFileSync('killall', ['-9', name]);
    } catch (error) {
      console.log(`[safari-games] nothing to end for ${name}`);
    }
  }
  await sleep(3_000);
}

/** Waits `ms` milliseconds. */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
