# Foony Safari games check

Plays every game on [foony.com](https://foony.com) in real browsers, on GitHub's Mac machines. It checks
Mac Safari, Mac Chrome, Mac Firefox, and Safari in Apple's iPhone and iPad simulators. A second check
opens the pages outside the games.

For each game it opens the game page with `?instantJoin=true`, which makes the page create a private
room and enter it. It starts a game against bots from that room's lobby, taps around the board like a
player, and saves screenshots. In 8 Ball Pool, 9 Ball Pool and Snooker it also takes one
real shot. In Foon-o it plays five real turns instead: it taps a card that can be played (a wild card
first, then red in the colour picker), or the deck when no card can be played. It reports a game as
broken when Safari crashes, the page shows the crash screen, the page scrolls sideways, the game never
opens a room, the player loses their seat before the first tap, the server does not answer the shot,
or a Foon-o tap does not play or draw a card. Page errors are listed too.

The table also shows **First ping**: how long after the room opened the page first told the server
it is there. The server holds a new player's seat for a short time only, so a late first ping is how
a slow phone loses its seat.

## Run it

1. Open the **Actions** tab, pick **Safari games check**, and press **Run workflow**.
2. Fill in the two boxes, or keep the defaults:
   - **targets**: `mac` for Mac Safari, `mac chrome`, `mac firefox`, or simulator names such as `iPhone SE`, `iPhone 16`,
     `iPad mini`. A name uses the newest iOS on the machine. Add a version to pick an older one, such
     as `iPhone 16 @ 18`. Each target runs on its own Mac machine at the same time.
   - **Old iOS**: the machines have iOS 18.5 and newer. A target with an exact older version and an
     exact device name, such as `iPhone 8 @ 15.5` or `iPhone SE (3rd generation) @ 17.5`, downloads
     that iOS Simulator from Apple first. That adds about 10 minutes. Apple offers iOS 15.2 to 17.5.
     iOS 15.0 and older do not run on these machines.
   - **Newer machine**: add ` on macos-26` to a target to use GitHub's macOS 26 image, which has
     newer iOS versions, such as `iPhone 17 @ 26.5 on macos-26`.
   - **games**: `all` for every game linked from foony.com/games, or slugs such as `chess,ludo`.
   - **probe**: `games` plays the games. `pages` opens the pages outside the games (home, shop, news,
     profile and so on), scrolls through each one, opens the login box, and follows a link to a game
     and back. It never logs in. `images` only checks which pictures Safari can load: every
     picture in `probe-images/urls.txt` from foony.com, and the made-up pictures in
     `probe-images/palette/` (1 to 200 colours, lossless and lossy WebP). `supporter` plays Carom and Foony
     Brawl, which only Supporters can start, on the site's component viewer, and checks the shortcut hints and
     Cmd+Z in two map editors. It opens no room. Mac browsers only.
3. All games take 30 to 60 minutes per target.

Next to each page picture is a picture of the whole Mac screen (`-screen.jpg`), because Safari's own
pictures can miss a game drawn by the graphics chip. **Canvas colours** counts the colours the game
drew: 0 or 1 means an empty table.

When it ends, the run page shows a table for each target. The screenshots and `results.jsonl` are
under **Artifacts** at the bottom of the run page.

This repo is public, so the Mac machines are free. If it ever goes private, every Mac minute is billed.

## Safety

A test tap on an ad counts as an invalid ad click. So every page opens with `?noads=true`, the site's own
switch that turns all ads off. The workflow also blocks the ad servers on the test machine, and the whole
check stops at once if a press opens a new tab. Before each tap, the script still checks what is under that point and skips frames, ad slots and links that leave the
site. Buttons are only pressed by their exact text.

The script never presses the game menu's Play Bots, Quick Play or Play Online. For some players Play
Bots makes a public room in one press, and Quick Play matches real players. It presses the lobby's
Play Bots or Start Game only while the page is still in its own private room.

## iOS Simulator input

Apple's automation sends broken touch input into the simulator: a press arrives without its release,
and leftover presses can look like a swipe to Safari. So in the simulator the script sends no
automation input at all. It presses buttons with a JavaScript click, and a tap is a clean set of
touch, pointer and mouse events sent from JavaScript at that point. Mac Safari gets real WebDriver
input.

## Run it on your own Mac

```bash
safaridriver --enable   # once, asks for your password
safaridriver -p 4444 &
GAMES=chess,ludo node sweep.mjs
```

Results go to `safari-results/`. Set `SIMULATOR_UDID` (from `xcrun simctl list devices`) to use a
booted iOS Simulator instead of Mac Safari.
