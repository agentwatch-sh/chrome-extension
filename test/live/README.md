# Live test: both extensions in real Chromium

This test runs the sender and the receiver in two real, headed Chromium
browsers on a Linux box, each on its own private X display. A local stub box
and a local stub daemon stand in for agentwatch. The test sends a site's full
state from the operator's Chromium to the agent's Chromium and checks what the
site's first script sees there. It also checks the scope block (two lists, one scope), and it
drives the agent package's bridge (contract C10) through the stub daemon: the
frame rules, the navigation-header rule, and the eager attach with the hold of
a new tab.

It never contacts a real site and never signs in anywhere. All test sites are
`*.localhost` hosts on one local server, and `www.plain.test`, which the agent
Chromium maps to the same loopback server (`--host-resolver-rules`): a plain
`http:` site that is not localhost. All cookie and storage values are
made-up test values, and no log, result or screenshot holds one: the logs keep
names and counts, and the server compares the two sides in memory.

## Requirements

- Linux with `Xvfb`, `xdotool`, `ffmpeg`, `python3` (standard library only)
  and Chromium at `/usr/bin/chromium` (set `CHROMIUM` for another path).
  Google Chrome is not a drop-in `CHROMIUM`: it ignores `--load-extension`
  (measured with Google Chrome 157, review-22 of board ab-v16.34; it installed
  the packed agent 0.2.0 of its tools folder's external file instead). To load
  the unpacked `agent/` there, start it with `--remote-debugging-pipe
  --enable-unsafe-extension-debugging` and send `Extensions.loadUnpacked`
  with the folder's path on the pipe. This harness does not do that; see
  "Run it with Google Chrome 157" below.
- A free loopback port (default 8771; set `LIVE_PORT`) and two free X
  displays from `LIVE_DISPLAY` (default 90) to 189, never a reserved one (see "Two rules").
- `HOLD_TRIALS` (default 10): the trials of each kind of new tab in the case
  `hold`.
- `OPENER_TRIALS` (default 5): the popups of the case `popup_opener` for each state of the eager
  attach.
- `POPUP_TRIALS` (default 3): the popups of each kind in the case `popup_hold`.

## Two rules: no orphans, one harness at a time

Both live harnesses here (`run.sh` and `workers.py`) follow the two rules of agent-browser's
`test/live/README.md`, with a copy of agent-browser's guard, `harness_guard.py`
(each repository keeps its own copy; this one also has `--caller`), and the same lock file:

1. **No orphans.** Before its first Xvfb or Chromium, a harness starts the guard, a process of its
   own outside the driver's process tree and session. While the driver runs, the guard records each
   process of the driver's tree every 0.5 s (from one `/proc` snapshot: pid, start time, and a pidfd
   that it checks against that start time) and each process that the driver names (`run.sh`: each
   pid file of `<run>/pids/`; `workers.py`: `track()`), if that process is in the driver's tree or
   started after the guard. When the driver ends, also by a `kill -9`, the guard sends SIGTERM to
   each recorded process that still runs with its recorded start time, and to their children
   (Chromium's helpers, `host.py`), SIGKILL after 5 s, and waits until all are gone (at most 20 s).
   It signals through the record's pidfd, so a process that took a recorded pid later gets no signal
   (only when `pidfd_open` fails with an error other than ESRCH, for example with no fd left, does it
   check the start time right before the signal, a short gap). So ps
   shows no recorded Xvfb, Chromium, `server.py` or `host.py` of the run within about 5 s of the
   driver's end. The limit: a process that leaves the driver's tree within 0.5 s of its start (a
   double fork, for example a crash handler such as Chromium's crashpad when crash reports are on)
   and that the driver does not name is not recorded, and can outlive the run. So can a process of
   the driver's tree that started less than about 0.03 s before a SIGTERM to the guard, if no poll
   recorded it and the driver does not name it (board ab-v16.89).
2. **One at a time.** The guard takes `flock` on `~/.cache/agent-harness/harness.lock` (one file for
   each user, the same file as agent-browser's harnesses) before the harness starts Xvfb or Chromium.
   It waits at most `HARNESS_LOCK_WAIT` seconds (default 1200) and writes one line on stderr while it
   waits, with the holder's line. When the time runs out, the harness starts nothing (`run.sh`:
   exit 2; `workers.py`: exit 2). The guard holds the lock until the run's processes are gone. It
   closes every fd that it inherited, from 3 up (for example heavy.lock's fd under `flock`), so it
   holds no outer lock. `HARNESS_LOCK` names another lock file, for the tests only: such a guard says
   so on stderr, and that harness waits only for harnesses with the same `HARNESS_LOCK`. The agents'
   outer lock, the box's shared heavy-job lock, if it has one, around a whole job, is always the
   outer one: no harness takes it, so the two locks cannot deadlock. This repository has no fuzz or
   mutation runner; the agents' runners outside it keep the manager's cap (at most 2 fuzz runs at
   once, each under heavy.lock).

The driver of `run.sh` (`all` mode) is the script itself. After `run.sh up` alone, the run lives
until `run.sh down` or until `LIVE_UP_LIMIT` seconds (default 3600): then the guard stops it. The
limit also ends a `run.sh test DIR` that still runs: give `LIVE_UP_LIMIT` more than the cases need.
The guard of a run writes its lines after the lock into `<run>/logs/guard.log` (so `run.sh up` keeps
no pipe of its caller open). A caller that closed stdin, stdout or stderr (`run.sh up <&-`) gets
`/dev/null` there in the guard first, so the guard's lock fd is 3 or higher and stays open. `run.sh down DIR` (a relative path or a trailing `/` names the same run) stops a run only through its
live guard, the process whose argv has `harness_guard.py` and `--pid-dir <run>/pids` as whole fields: it sends the
guard SIGTERM and waits until the guard has stopped the run and ended. When the guard is gone (it
already stopped the run, at the driver's end or at the limit), `down` signals nothing, because a pid
file of the run can name a process that took that pid later. After the SIGTERM, the guard takes a
new process of the driver's tree into the run only if that process started before the SIGTERM (by its
start time). In `all` mode, `up` runs in the script itself, not in a subshell, and `down` runs in the
script's EXIT trap, in the driver itself: its `sleep` starts after the SIGTERM, so the guard stops no
process of `down`. After a successful `up`, `run.sh` exits with the live run's own code (board
ab-v16.89). When a step of `up` fails, `run.sh` exits with that step's own code (board ab-v16.92),
also after `run.sh up` alone. Two exceptions: when `down` itself fails (the guard still runs after
30 s), `run.sh` exits 1, and a SIGINT or SIGTERM in `up` after the guard's answer ends it with 130.
A SIGTERM while the guard waits for the lock ends `run.sh` at once, and its guard then ends too,
without the lock: in `all` mode because its driver is gone, after `run.sh up` alone because
`run.sh` (the guard's `--caller`) ended before the run's first pid file. The same rule ends the
guard of `run.sh up` alone, and frees the lock, when `run.sh` ends by a signal after the guard's
answer but before its first pid file (for example a SIGTERM before `up`'s INT/TERM trap).

`run.sh` never takes the X displays 0, 90 (agentwatch's agent browser on the Linux server, the operator's),
147, 190, 191 or 192, whatever `LIVE_DISPLAY` is (`RESERVED_DISPLAYS`, the same list as in
`harness_guard.py`): when such a display stops, its socket and lock file go, so the free test alone
would take it. `run.sh displays` prints the two displays that `up` would take now. `workers.py`
refuses a reserved `DISPLAY_N` (exit 2, before it makes its run folder).

`test/harness-guard.test.mjs` checks both forms with stand-in processes, and `run.sh displays` and
`run.sh down` themselves. It also runs a copy of `run.sh` whose steps of `up` after the guard are
stand-ins, one of which fails.

## Run it

```sh
test/live/run.sh                     # start everything, run every case, stop everything
```

Or step by step:

```sh
run=$(test/live/run.sh up)           # start; prints the run folder
test/live/run.sh test "$run"         # every case (or name cases: link send_s1 nav_cases ...)
test/live/run.sh down "$run"         # stop every process of the run
```

Each run makes its own folder `test/live/.run/<stamp>/` (git-ignored). It
holds `results.json`, the screenshots (`shots/`), and the logs (`logs/`:
`events.jsonl` is the server's request log, page logs and the stub daemon's
messages; `host.log` is the native host's log). The run folder is 0700, and in `all` mode the
files that `live.py` writes there are 0600 (`up`'s `umask 077`): only this user and its own
processes read them, so they keep that mode. The two Unix sockets
(`daemon.sock`, `ctl.sock`) are in a short private folder `/tmp/aw-live.XXXXXX`
(0700, named in the run's `env.json`; `<sockets>` below): a socket path holds at
most 107 bytes, so the harness also runs from a checkout with a long path. The script deletes
nothing. Remove `test/live/.run/` by hand when you are done; the system clears
`/tmp`.

Chromium writes `agent/_metadata/` (its indexed DNR ruleset) into the
agent folder that it loads. The folder is git-ignored. Remove it by hand
too if you want a clean tree.

## The per-scope contract in this harness

The receiver (0.3.x) applies `set_scopes`, not `set_allowlist` (C4). The stub daemon sends
`{"lists": {"live": <sites>, "operator": <sites plus operator-only.localhost>},
"scopes": {"live": "live"}, "default": "live", "operator": "operator"}`.
The lists apply to these kinds of tab:

- A tab that the harness opens through the bridge: `tabs.create` (and `windows.create`) take the
  scope as their second arg (`SCOPE = "live"` in `live.py`), and a popup of such a tab inherits it.
  `tabs.create` opens `about:blank` only (C10), so `new_tab(url)` creates a blank tab, attaches,
  and sends `Page.navigate`.
- The tab that the driver types into with xdotool in the agent Chromium. A tab of no scope and no
  mark has no list and fails closed (C5). So each case starts with Ctrl+T: a tab that starts at
  `chrome://newtab/` has the operator mark (C10), and the `operator` field gives it the separate `operator` list. An
  import or a list change closes the driver's tab, so the driver opens a new one before each case.
- Any other tab: no list.

The scope rules are two per list used by an open tab (`main_frame`, and `sub_frame` with `object`).
At the first `set_scopes`, only marked tabs use a list, so it answers `rules` 2.
The receiver's hello must carry `"features": ["scopes"]`; the case
`link` checks it.

The case `operator_list` checks the list choice explicitly. The marked tab loads
`www.operator-only.localhost`. A tab in scope `live` gets a blocked event for that host,
with no request at the server. A receiver that swaps the two lists fails this check.

Since the receiver no longer lets a client open a tab at a URL, the case `hold` has no row for
`tabs.create` with a URL, and its check of a page with a frame uses a blank tab that the client
navigates. Each frame request must reach the server at or after the release.
A missing frame request fails the case. The case also keeps its checks that the first
page request comes after the release and that the page loads. `hold.json` records each
trial's `frame_after_release` and `release_to_frame_ms`.

`npm test` also runs the Python tests in `test_live.py`. They reject missing or early
frame requests and a shared operator and scope list.

## The act of the stored sign-ins: the case `act`

The case `act` (board ab-v16.97.3; contracts C4, C5 and C10, the act of the stored sign-ins) drives the
receiver's part of the sign-in act as agent-browser's service will: through the stub daemon's channel bridge and
its control op `act` (the main requests `act_rules`, `act_cookies` and `act_end`). The list of scope `live` gains
`signin.localhost` and `tracker.localhost`: the tracker is on the list, so only the act's rules stop a request to
it. The case checks:

- `windows.create` with `incognito` `true` and the mark `act` opens an incognito window (the incognito allow
  comes from the profile's `Preferences`), and `bridge.tabScopes` leaves its tab out;
- `windows.get` of the act window answers it, and `windows.update` of it gets `not an agent window`;
- `act_rules` with the origin `http://www.signin.localhost:<port>` as the only origin of `send_to` answers the
  rule ids 10 to 15;
- from the act tab's page: a fetch, an image, a beacon and a WebSocket to the tracker (rule A), a fetch to a
  subdomain of the site (rule D), a fetch from an `about:blank` popup (rule C), and from a tab of the default
  context of the site a fetch to the tracker (rule C in every tab) reach no server; a fetch and a WebSocket
  (`ws:`) to the site's own origin (rule E) and a top-level GET to the tracker reach the server; a form's POST to
  the tracker (rule B) does not;
- the act's popups join rules A, B, D and E (review-ce44): a form's POST into a popup (rule B) and a popup's own
  fetch after its top-level GET to the tracker (rule A) reach no server, and the popup's GET does;
- no `blocked` notice names the act tab;
- `act_cookies` gives the act store's cookie of the site (a made-up value that the act tab's page wrote), not
  the default context's;
- `act_end` closes the act window (no incognito tab is left), and then the default context's request to the
  tracker passes again.

The driver prints cookie names only, never a value. Before `act_rules` the case fires the same requests once
more as a control: each of them must reach the server, so a request that the rules stop is stopped by the rules.

Run of 2026-11-12 after review-ce44's fix round (the same setup, `run.sh test <run> link act`): **15 checks, 15
passed**. The control: 11 of 11 requests, and 3 of 3 of the popup rows (a POST into a popup, a popup's GET to the
tracker and its fetch there), reached the server. With the rules: 3 of 11, and 1 of 3 of the popup rows (the
popup's GET) reached it. `act_end` closed 7 tabs (the act tab and six popups), and no incognito tab was left.

Run of 2026-11-12 on the Linux server (Chromium 156.0.8078.79, the unpacked receiver 0.3.6 of the branch
`ab-v16.97.3-act-window`, `LIVE_DISPLAY=171`, displays 171 and 172, `run.sh up`, then `run.sh test <run> link act`,
then `run.sh down`, under the shared heavy-job lock): **13 checks, 13 passed**. The act window was incognito, and
`bridge.tabScopes` did not list its tab; `windows.get` answered it (bounds 0, 0, 1279, 899: the case does not move
it); `windows.update` of it got `not an agent window`. The control: 11 of 11 requests reached the server. With
the rules (ids 10 to 15): 3 of 11 reached it (the site's own fetch and WebSocket, and the top-level GET); no
`blocked` notice named the act tab; `act_cookies` gave the act store's cookie name only; `act_end` closed 3 tabs
(the act tab and two popups), no incognito tab was left, and the default context's request reached the server
again. A run of every case before it (the same branch, `run.sh` in `all` mode): 75 checks, 74 passed; the one
failure is the accepted partitioned-cookie check (below), and the case `act` stopped at a fault of its own first
version, which the run above fixed.

## The opener look-up: the case `popup_opener`

The case `popup_opener` (C10, the opener look-up; receiver 0.3.18) adds `opener.localhost` to the
lists and opens a tab of scope `live` at `www.opener.localhost/stopped`: a page whose own load
`window.stop()` ends while an image (`/slow`) still loads. Chrome then sends no
`webNavigation.onCreatedNavigationTarget` for a tab that the page opens. The page opens
`OPENER_TRIALS` popups by `window.open`, with the eager attach on, then off. The case checks:

- the opener's load ended with a main-frame `webNavigation.onErrorOccurred`;
- with the eager attach on, each popup gets no navigation target, its `bridge.tabScope` comes
  before its `tabs.onCreated` (the scope `live` in `bridge.tabScopes`), it is attached and held, no
  `blocked` notice names it, and its page loads after `bridge.release`;
- with the eager attach off, no look-up runs: each popup gets no navigation target and no scope,
  as before 0.3.18, and a `blocked` notice names its first request;
- each popup's own `Target.getTargetInfo` names the opener's target, the target info of a tab of
  `tabs.create` names no opener, and the bridge refuses (`not an agent tab`) the operator's marked
  tabs of Ctrl+T and Ctrl+N. `chrome.debugger` answers `Target.getTargetInfo` for its own target
  only ("Not allowed" with another target's `targetId`), so the case cannot read a marked tab's
  target info.

`<run>/popup-opener.json` holds the rows.

Run of 2026-12-01 on the Linux server, Chromium 156.0.8078.114, receiver 0.3.18 (unpacked `agent/`),
`OPENER_TRIALS=10`, `run.sh up`, `run.sh test <run> link popup_opener`, `run.sh down`
(`LIVE_DISPLAY=150`, under the shared heavy lock): **7 checks, 6 passed**. The four checks of
`popup_opener` passed: with the eager attach on, 10 of 10 popups had no navigation target, got
`bridge.tabScope` before `tabs.onCreated` in scope `live`, were attached and held, had no `blocked`
notice and loaded after the release; with it off, 10 of 10 had no scope and a `blocked` notice.
Each popup's target info named the opener; the tab of `tabs.create` had no `openerId`. The one
failure is the `link` case's hello check (the feature `blanket` since 0.3.16, above). A run just
before it (5 trials, a receiver that took an empty history for a copy's) adopted 4 of 5 with the
eager attach on; the fifth got no scope.

The target info of the operator's tabs and of copies of tabs, measured outside this harness
(browser-level CDP and a small extension that attaches and holds each new tab as the receiver does,
Chromium 156.0.8078.114 on a private Xvfb display, keys and clicks by xdotool): a tab of Ctrl+T and
a tab of Ctrl+N had no `openerId` (3 of 3 each, a local web page active), while a popup of
`window.open` named that page, also with `noopener` (3 of 3 each). A copy of a tab
(`chrome.tabs.duplicate`, a middle-click on Back, Forward or Reload) named its source's opener, and
every entry of its history was a `reload` entry (9 of 9, with Ctrl+Shift+T); no history entry of
14 popups of 7 kinds was. C10 gives the rows.

## The hold of a popup: the case `popup_hold`

The case `popup_hold` (C10, the hold of a new tab; receiver 0.3.19) adds `s1.localhost` and
`s2.localhost` to the lists and opens `www.s1.localhost/popup-opener`, whose script opens popups of
the kinds of the spike of 2026-12-04: `window.open` as a popup and as a tab, `window.open("")`, a
popup of `www.s2.localhost`, each with the opener's script into its `about:blank` (a beacon, a fetch,
an image, an inline script's beacon, a frame, a frame in a frame, a `srcdoc` frame, a frame of
`www.s2.localhost`, a dedicated worker and a `blob:` worker), then `noopener` and a `target=_blank`
link. Then popups whose opener goes: an opener tab that calls `window.close()` right after
`window.open` (when Chrome keeps it, the driver closes it), and a frame that opens the popup on a click (`Input.dispatchMouseEvent`) and removes itself at once. The
kind `workers` also starts a shared worker and a service worker, from the popup's `about:blank` and
from the opener. The popup's own page sends a beacon, a fetch and an image. Each request's path
names its trial and its kind (`/m/<trial>/<what>`). As agent-browser's guard does, the opener's own
session holds `Fetch` for every type; the driver continues its paused requests after the popup's
release. The case checks:

- each popup that its opener can reach is attached and held, and each of its requests reaches the
  site only after `bridge.release`; no hold event reaches the relay;
- each `noopener` popup and popup of a link is attached, and its page loads (the details count the
  requests that left before the hold was on);
- each popup whose opener goes is attached and held, and each request of its own session reaches
  the site only after the release;
- the shared worker's and the service worker's requests: a measurement, in the details;
- a popup with no release (`HOLD_MAX_MS`) and a popup that the driver detaches before the release:
  no request of the popup's own session reaches the site.

`<run>/popup-hold.json` holds the rows. The case `hold` checks too that `HOLD_MAX_MS` fails a
`window.open` popup's held request, and lets a tab with no opener load.

Run of 2026-12-04 on the Linux server, Chromium 156.0.8078.129, the unpacked receiver 0.3.19 of the
branch, `HOLD_TRIALS=5 POPUP_TRIALS=3`, `run.sh up`, `run.sh test <run> link agent_old_state hold
popup_hold popup_opener`, `run.sh down` (`LIVE_DISPLAY=150`, under the shared heavy lock): **23
checks, 22 passed**. The one failure is the `link` case's hello check (the feature `blanket`, above).
`popup_hold`: 12 of 12 popups that the opener can reach had every request held, 94 of 94 of the
popup's session (the frames of each kind, the dedicated and `blob:` workers, the document's requests)
and 39 of 39 of the opener's; 24 of 24 requests of 6 `noopener` and link popups came after the release
(the static rule 1 blocked each first request, and the retry's reload was held); 54 of 54 of the
popups whose opener goes. Chrome did not close the opener tab that called `window.close()` (a tab that
no script opened), so the driver closed it 2 s later. The kind `workers`: the scripts of the shared
workers waited for the release (3 of 3 from the popup, 3 of 3 from the opener), the fetch of the
opener's shared worker passed the opener's `Fetch` unpaused (3 of 3), the opener's service worker sent
its script request and its install request about 1 s before the release (3 of 3), and a registration
from the popup's `about:blank` failed (3 of 3). With no release and with a detach (2 each), no request
of the popup's session reached the site, and the main frame ended with `net::ERR_ABORTED`. `hold`: 5
of 5 `window.open` popups with no release never reached the site, and 2 of 2 blank tabs with no
release loaded 5000 ms after `tabs.onCreated`.

## Run it with Google Chrome 157

`run.sh` loads the receiver with `--load-extension`, which Google Chrome 157 ignores. To load the
unpacked `agent/` of a checkout there (measured by review-22 of board ab-v16.34; `run.sh` does not
do this):

1. Start Chrome with a fresh `--user-data-dir`, `--remote-debugging-pipe`,
   `--enable-unsafe-extension-debugging`, `--no-first-run`, and no `--load-extension`.
   (With the pipe, a stdio pair of file descriptors 3 and 4 replaces the debugging port.)
2. On the pipe (messages end with a NUL byte), send
   `{"id":1,"method":"Extensions.loadUnpacked","params":{"path":"<repo>/agent"}}`.
   The answer holds the extension ID, which is the receiver ID (its manifest `key` fixes it).
3. Chrome also installs the packed agent 0.2.0 from the external file
   `opt/google/chrome/extensions/ifhfjdmdbgbnmllffiadajepajbcdnai.json` of its tools folder in every
   profile. Check that the hello of the receiver says the version of your branch.

Start the stub server, the native host and the driver as `run.sh up` does, and replace only the
Chromium start of the agent. The sender (operator) side stays on Chromium.

## Another site's cookies across a send: `keep_before` and `keep_after` (board ab-dkr)

An import removes the cookies of its own domain only (C6 step 1): every other cookie of the agent
profile stays. Before `send_s1`, the case `keep_before` adds `keep.localhost` to the lists and opens
`www.keep.localhost/setup` in the agent Chromium, which sets the 11 cookie kinds of `/setup` (the
partitioned one too) and its page storage. The driver writes the cookie names that the report page
sees (its Cookie header and `document.cookie`) to `<run>/keep-before.json`. After `send_s1`, the
case `keep_after` opens `www.keep.localhost/report` again and checks that the page sees the same
names.

Run of 2026-11-27 on the Linux server, Chromium 156.0.8078.108, receiver 0.3.17 (unpacked `agent/`),
`run.sh test` with the cases `link agent_old_state add_box operator_setup box_login keep_before
send_s1 keep_after` (`LIVE_DISPLAY=180`, under the shared heavy lock): **26 checks, 24 passed, 2
failed**. Both new checks pass: before and after the send, the agent's report page of
`www.keep.localhost` sees the same 10 names in the Cookie header (`c_part` among them) and the same
9 in `document.cookie`, and the import answers `cookies_removed` 3 (the old agent cookies of
`s1.localhost`). The two failures are not of this task: the accepted partitioned-cookie check (CHIPS
on an http `*.localhost` site, below), and the `link` case's hello check, which still expects the
features `["scopes", "act", "fetch", "pay"]` while the receiver says `blanket` too (since 0.3.16).

## The worker removal of the recorded origins: `workers.py`

`workers.py` is the live check of board task ab-v16.74 (C5, the worker removal of the recorded
origins; the operator's answer ab-214, review-30 and the lead's decisions). It repeats the measure of
board task ab-v16.73: a service worker of a host on no list, registered from the operator's marked
tab with `"*"`, answers a navigation of a client-attached tab of scope A with its own page, or with
a cached signed-in page (a made-up cookie). It is one Python file (standard library only) with its
own Xvfb, its own Chromium, a copy of the unpacked agent, `host.py` as the native host, a stub
daemon and the test sites (all `*.localhost`, on two loopback ports), and no relay. It starts only
its own processes and stops only those, by the pids that it recorded. Before its Xvfb it takes the
harness lock and starts the guard (see "Two rules").

```sh
DISPLAY_N=142 test/live/workers.py            # run folder test/live/.run/workers-<stamp>, ports 8774 and 8775
test/live/workers.py <run folder> <port>      # or name them (PORT_B: the second port, default port + 1)
```

The cases: `floor` (the merge guard's floor, below), `before` (two marked tabs stay on the two hosts: the worker's page commits, the residue),
`after` (both marked tabs leave: no commit, no script, no read, no request), `frame` (a second marked
tab shows the host in a sub-frame: the worker stays; after that page leaves: no commit), `race` (a
client's `Page.navigate` 0, 100 or 300 ms after the leave's request), `error` (a leave for the error
page of a refused connection: review-30 B1), `site` (review-30's probe 2: two origins of one site,
and a frame's partitioned worker under that site; the site rule), `session` (a tab of scope C
registers a worker on C's site; a `set_scopes` ends C's list), `flood` (review-30b B1: two marked
tabs with 600 frames of distinct hosts each; the open page's worker and two listed workers stay; a
list's end during the flood keeps the open page's worker; after the flood the gap after a leave is
still closed; review-30c B1: the guard's times before and during the flood, with limits), `gone`
(the marked tab's next
navigation to the host is a network request) and, with `RESTORE_TRIALS`, C6's restore tab. The
environment: `TRIALS` (20), `CACHE_TRIALS` (10), `CTRL_TRIALS` (5), `AFTER_TRIALS` (20),
`FRAME_TRIALS` (5), `RACE_REPS` (4), `ERROR_TRIALS` (5), `SITE_REPS` (3), `SESSION_TRIALS` (5),
`FLOOD_FRAMES` (600 per tab; 0: no flood), `FLOOD_TRIALS` (5), `FLOOD_NOTICE_MS` (250: the limit
of the blocked notice during the flood), `FLOOD_BLANK_MS` (150: the limit of the worker's page from
commit to `about:blank` during the flood), `CASES` (`flood`: the setup and the case flood only, for
example a timing run of another receiver with `RECEIVER`; `floor`: the case floor only, below),
`RESTORE_TRIALS` (0), `READERS` (1: every reader of ab-v16.73; 0: only `Page.enable`), `EAGER`,
`PORT_B`, `CHROMIUM`, `RECEIVER`. The run folder holds `results.json`, `summary.json`, the rows of
each case, the logs, the screenshots and the screencast frames. The script deletes nothing.

Result on the Linux server (2026-11-06, Chromium 156.0.8078.79, receiver 0.3.5 of the branch
`ab-v16.74-sw-remove` after review-30e, `DISPLAY_N=142`, the defaults): 51 of 51 checks passed.

| Case | Trials | Worker's page committed (seen by the client) | Requests to the host |
| --- | --- | --- | --- |
| before, own-page worker (link and `Page.navigate`) | 40 | 40 | 0 |
| before, cached signed-in page | 20 | 19 (cookie sent in 19) | 0 |
| before, control (no worker) | 10 | 0 | 0 |
| after the leave, own-page worker | 40 | 0 | 0 |
| after the leave, cached signed-in page | 40 | 0 | 0 |
| frame: the host in a second marked tab's frame | 10 | 10 | 0 |
| frame: after that page left | 10 | 0 | 0 |
| race: `Page.navigate` 4 to 17 ms after the leave's request | 4 | 4 | 0 |
| race: 100 ms or 300 ms after it | 8 | 0 | 0 |
| error: after a leave for an error page | 10 | 0 | 0 |
| session: scope C's list in force | 10 | 9 | 0 |
| session: after the `set_scopes` that ended it | 10 | 0 | 0 |
| flood: D's site after the `set_scopes` that ended D's list | 10 | 0 | 0 |
| flood: the open page's host after the flood and the leave | 10 | 0 | 0 |

Every trial ended at `about:blank` with one correct `blocked`. Before the leave, the worker's page
stayed 21 to 52 ms from its commit to `about:blank`; the client read every page that committed (the
title event and its init script). The case `site`: the second marked tab's new frames of
`www.nolist3.localhost` got the frame's worker in 3 of 3 before and 3 of 3 after the first tab left
the other origin of the site; after the second tab left the site too, the next frame went to the
network. The case `flood` (1200 frames in 20 s): the open page's worker, D's listed worker and the
canary on A's list answered before, during the flood and after one more new origin; at D's list end
the open page's worker and the canary stayed (the bound refuses and evicts no recorded origin). The
guard's times (a client's `Page.navigate`, 5 each): before the flood, the blocked notice 22 to 24 ms
after the command and the worker's page 21 to 36 ms from its commit to `about:blank`; during the
flood, 29 to 38 ms and 20 to 30 ms (limits 250 ms and 150 ms). With only `Page.enable`
(`READERS=0 CASES=flood`, review-30c's method), one run after the other, during the flood: this
head 26 to 41 ms and 25 to 59 ms; receiver 0.3.4 (`RECEIVER` = main 8a3b66f's `agent/`) 25 to 34 ms
and 27 to 60 ms. After the leave, the marked tab's next navigation to the host was a network request (no worker).

### The merge guard's floor: the case `floor`

The case `floor` (C5, the merge guard's floor, rule 89; board ab-v16.100) runs first, before the
worker setup; `CASES=floor` runs it alone. A tab of scope F (list `sitef.localhost` and
`github-standin.localhost`) is a bridge tab, and `bridge.mergeGuard` guards it with the stand-in
guarded host `github-standin.localhost` (no real GitHub). The tab opens a page of
`www.sitef.localhost` with a frame of `www.framef.localhost`, and the frame posts to the stand-in
(`fetch` with `POST`, `no-cors`): rule 89 blocks it, so the frame's `fetch` fails and the server
sees no post. Then the stand-in's own page in that tab posts to its host: it passes. Then the
operator's marked tab (Ctrl+T) opens the same page: the frame's post passes, because rules 9 and 89
leave the marked tabs out. At the end the case sends `bridge.mergeGuard` with no host and no tab,
and closes its two tabs.

Result on the Linux server (2026-11-16, Chromium 156.0.8078.79, receiver 0.3.11 of the branch
`ab-v16.100-floor-initiator`, `DISPLAY_N=169 CASES=floor`): 7 of 7 checks passed. The guarded
tab's frame: its `fetch` failed, 0 posts at the stand-in; the stand-in's own page: 1 post; the
marked tab's frame: 1 post.

## What the run sets up

| Piece | What it is |
| --- | --- |
| Two private displays | `Xvfb :N -nolisten tcp -auth <file>`, one for each Chromium. Each auth file (0600) holds one FamilyWild MIT-MAGIC-COOKIE-1 entry from `os.urandom`; the cookie never enters an argv. The script checks that a client without the cookie is refused. |
| The agent Chromium | `--user-data-dir=<run>/agent --no-first-run --no-default-browser-check --password-store=basic --load-extension=<repo>/agent --silent-debugger-extension-api "--host-resolver-rules=MAP www.plain.test 127.0.0.1"`, headed, no remote debugging. Its profile holds the native host manifest `NativeMessagingHosts/sh.agentwatch.browser.json` (allowed origin: the receiver ID), whose `path` is a 0700 wrapper that runs `host.py`, and a `Default/Preferences` with the receiver's incognito allow (`extensions.settings.<receiver ID>.incognito: true`), as agent-browser's service writes it before each Chrome start (the case `act`). |
| The operator Chromium | A copy of `operator/` in `<run>/sender-copy/`, whose manifest gains a test-only `commands._execute_action` shortcut (Ctrl+Shift+U) so that xdotool can open the popup. The `key` stays, so the ID stays. The committed `operator/` is never changed. |
| `server.py` | One HTTP server on 127.0.0.1, routed by the Host header: the test sites, and the stub box at `box.localhost` (`/login` sets a made-up login cookie; `GET /api/browser/targets`; `POST /api/browser/send` checks `Origin` and the cookie, caps the body at 33,554,432 bytes, then asks the stub daemon to add the domain to the list (`set_scopes`) and to import). The stub daemon listens on `<sockets>/daemon.sock` (0600) and speaks contract C4: it sends each request as parts of 700,000 bytes, one main request at a time. On channel `bridge` it sends the driver's bridge requests (C10) at the same time, and it logs each bridge event by its name, tab and outcome (of a paused request its id and path), never a header, a body or other params. A control socket `<sockets>/ctl.sock` serves the driver. |
| `host.py` | The native messaging host for this test only: Chrome's stdio messages to one NDJSON line each on the stub daemon's socket, and back. After each connect it tells the receiver `{"t":"link","up":true}`. |
| `live.py` | The driver: xdotool on each display, the control socket, and the checks. |

The test sites:

- `www.s1.localhost` `/setup` sets the probe's 11 cookie kinds and writes
  localStorage, sessionStorage, two IndexedDB databases (every C3 value kind,
  in-line, compound, generated and binary keys, unique and multiEntry
  indexes, and a non-extractable `CryptoKey`) and two caches. Then it opens
  `/report`.
- `/report`: its first script reports what it sees (cookies by
  `document.cookie`, by the Cookie header of the page request and of a `/sub`
  request, the storage areas, every IndexedDB record as a typed descriptor,
  every cache entry). The operator side and the agent side each report, and
  the server compares the two by name.
- `/agent-old`: the agent's own earlier state on the site (cookies, storage,
  an IndexedDB database, a newer version of `kinds`, a cache), which a send
  must replace (O19).
- `/nav?case=...`: the navigation cases of the probe (section 3 e) to
  `www.off.localhost`, with an off-list iframe (and a frame navigation to
  `www.off2.localhost`), script, image and fetch on the allowed page.
- `www.sw.localhost`: a service worker that answers every navigation with its
  own page and logs each path that it sees.
- `/link?to=<url>` (on any test site): one big link to `<url>`, at the place of
  the nav page's link block, so the driver clicks the same spot.
- `www.big30.localhost` and `www.big33.localhost`: an IndexedDB database of 30
  or 33 records of 1 MiB each.
- `/p/<name>` and `/f/<name>` (on any test site): a page and a frame whose path
  names one check, because the request log keeps no query value. `/pf/<name>`:
  a page with the one frame `/f/<name>`.

## Results

Run of 2026-11-09 on Linux, Chromium 156.0.8078.79, receiver 0.3.6,
`LIVE_DISPLAY=160 test/live/run.sh` (`all` mode, `HOLD_TRIALS=10`): **75 checks,
74 passed, 1 failed**. The run uses the harness guard and the shared heavy lock,
with `timeout 1500` inside the lock. Both Chromium instances use private displays,
160 and 161. Only the known partitioned-cookie check (CHIPS on an HTTP
`*.localhost` site) fails.

The operator-list check passes: the marked tab loads the operator-only host,
the scoped tab reports a block, and the server receives no scoped request.
All three hold frame trials report `caught`, `loaded`, and `frame_after_release`
as true. Their frame requests arrive 34, 32, and 35 ms after release.

The outer command exits 143 during cleanup. `down` signals the guard, which then
terminates the sleep child that `down` uses to wait. With `set -e`, the shell
exits 143. A shell-and-sleep reproduction and its signal trace confirm this cause.
Board ab-v16.89 fixes it: after the SIGTERM, the guard takes a new process of the
driver's tree into the run only if it started before the SIGTERM, so `run.sh`
exits with the live run's code (1 here).
The complete run takes about 265 seconds; the driver takes about 261 seconds
(an estimate). The guard measures cleanup at 0.1 seconds. The timeout does not
fire. The guard and a process check confirm that every recorded process stops.

Run of 2026-11-05 on the Linux server (Debian 13), Chromium from `/usr/bin/chromium`, `HOLD_TRIALS=10
test/live/run.sh` (`all` mode) in two private Xvfb displays, against the unpacked `agent/` of board
task ab-v16.56's branch (receiver 0.3.3, hello `features ["scopes"]`): **74 checks, 73 passed, 1
failed**. The one failure is the accepted test-site limit (the partitioned cookie of an http
`*.localhost` site, below). Every case runs on the per-scope contract (see "The per-scope contract in
this harness"). Changes against the run of 2026-11-04: the `link` case has one more check (the
hello's features); the first `set_scopes` answers `rules` 2; the case `hold` has no row for
`tabs.create` with a URL (the receiver opens `about:blank` only), and the page with a frame is held
and released as a blank tab that a client navigates. The hold, measured (`hold.json`):

| New tab | Caught | Trigger to `tabs.onCreated` (min, median, max) |
| --- | --- | --- |
| `tabs.create` with `about:blank`, then a client's `Page.navigate` before the release | 10 of 10 | 36, 42, 73 ms |
| `window.open` from an attached page (with `userGesture`) | 10 of 10 | 36, 40, 42 ms |
| a link with `target=_blank` (`noopener`) | 10 of 10 | 117, 127, 153 ms |

The tables below are the earlier runs. They keep the wording of their time (`set_allowlist`, a
`tabs.create` with a URL).

Run of 2026-11-04 on the Linux server (Debian 13), Chromium 156.0.8078.79, `HOLD_TRIALS=10 test/live/run.sh`
(`all` mode) from a clean run folder, against the agent package of board task ab-v16.17 (stage 2
part B, after its review): **73 checks, 72 passed, 1 failed**. The one failure is the accepted
test-site limit of the earlier runs (the partitioned cookie of an http `*.localhost` site, below).
Every earlier case passed with the frame rules and the navigation-header rule in force; the O13
cases show that a page of an allowlisted site still loads its off-list frame. The new cases:

| Case | Result | How measured |
| --- | --- | --- |
| bridge.info answers on channel bridge | pass | the stub daemon's bridge request: `bridge` 1, the receiver ID |
| plain http to a host that is not localhost: no Sec-Fetch-* header, also with rule 5 | pass | server request log for `www.plain.test`: no `Sec-Fetch-Site`, `-User`, `-Dest` or `-Mode`, for a `Page.navigate` and a page script's navigation |
| a Page.navigate sends Sec-Fetch-Site none and ?1, as a typed URL (rule 5) | pass | server request log (a `tabs.create` with a URL sends `none` and no `Sec-Fetch-User`) |
| a page script's navigation keeps its own Sec-Fetch-Site | pass | server request log: `same-origin`, `?1` |
| a Page.navigate to an off-list host is still blocked (rule 1 under rule 5) | pass | receiver `blocked` event; no request for the host |
| no frame, `<object>` or `<embed>` loads under an about:blank top page, from any host (rules 3 and 4) | pass | server request log: no request of the six (each kind from an off-list and an allowlisted host) |
| frames, `<object>` and `<embed>` of an allowlisted top page load from any host (rule 4, O11) | pass | server request log: all six; an `about:blank` popup of the allowlisted page loads all six too |
| bridge.attachNew [true] answers null | pass | bridge answer |
| eager attach: each new tab is attached and held | pass | `tabs.onCreated`: `attached` and `held` true for all 40 tabs |
| the hold keeps a first request that starts after it until bridge.release; the page then loads | pass | the request's time at the server against `tabs.onCreated` and the release; page log; no hold event reached the relay |
| HOLD_MAX_MS: a hold with no release ends after 5 s | pass | 4992 to 5003 ms from `tabs.onCreated` to the request (7 tabs) |
| a client's Fetch.enable during the hold: the held request's Fetch.requestPaused reaches the relay; the client continues it | pass | bridge `debugger.onEvent` (5 of 5); the request 4 to 6 ms after the client's `Fetch.continueRequest` |
| a held request that redirects loads after the release | pass | server request time; page log (5 of 5) |
| a frame of a page that the hold missed loads at once, not at the release | pass | 3 of 3 `tabs.create` with a URL of a page with a frame: the frame's request came before the release |
| bridge.attachNew [false]: a new tab is neither attached nor held | pass | `tabs.onCreated`; the request 14 to 20 ms after the event |
| an import with the eager attach on: the restore tab is neither attached nor held | pass | import answer (ok); `tabs.onCreated` of the restore tab; no debugger event of it reached the relay |

The hold, measured (`hold.json` in the run folder). Each trial opens one new tab with the eager
attach on, waits 1 s after `tabs.onCreated`, and sends `bridge.release`. A first request that reached
the server after the release was held ("caught"). One that reached it before 100 ms after the event
had left before the hold was on ("missed"). Any other time would mean a request passed a hold that
was on; none did.

| New tab | Caught | Trigger to `tabs.onCreated` (min, median, max) |
| --- | --- | --- |
| `tabs.create` with `about:blank`, then a client's `Page.navigate` before the release | 10 of 10 | 32, 38, 67 ms |
| `window.open` from an attached page (with `userGesture`) | 9 of 10; 24 of 25 with the trials of the other hold checks | 24, 28, 60 ms |
| a link with `target=_blank` (`noopener`) | 0 of 10 | 33, 37, 135 ms |
| `tabs.create` with a URL | 0 of 10 | 26, 31, 70 ms |

A caught request reached the server 4 to 15 ms (median 5) after the release. The two runs before
the review fixes caught `window.open` 23 and 24 of 25, links 0 of 10 and `tabs.create` with a URL 0
of 10. With the receiver's own timestamps (a scratch build, not committed): Chrome creates the first
request about 5 to 10 ms after `tabs.onCreated` reaches the worker; the attach takes 3 to 6 ms for a
`window.open` popup and 10 to 20 ms for a `noopener` popup; `tabs.create` starts its request before
the event. While the hold's `Fetch.enable` waited for the attach's answer, `window.open` was caught
8 of 18 times; now `Fetch.enable` goes right behind the attach. The opener's own
`Target.setAutoAttach` with `waitForDebuggerOnStart` does not attach a popup (measured: no
`Target.attachedToTarget`).

Run of 2026-11-01 on the Linux server (Debian 13), Chromium 156.0.8078.73, `test/live/run.sh` (`all` mode) from a
clean run folder, against head `33d0b74` after the fix wave plus the harness fix below: **57 checks,
56 passed, 1 failed**. The one failure is an accepted test-site limit (see below). The 55-check run
earlier the same day had the same failure. The two checks of the new `sw_removed` case and the
checks of `big30` and `big33` are in this run; the table lists each case once.

Harness fix in this re-run: `sw_removed` ran after `service_worker`, whose worker was still
registered, so that worker answered `/sw` with its own page and the registering script never ran
(setup check failed with `controlled: null`). The case now drops `sw.localhost` first, which makes the
receiver remove every worker. The block itself held in the failing run (a `blocked` event).

| Case | Result | How measured |
| --- | --- | --- |
| receiver links up and says hello | pass | stub daemon socket: link event, then hello |
| ping | pass | C4 ping through host.py |
| stub box refuses: targets without the login cookie | pass | direct HTTP request to the stub box |
| stub box refuses: targets with a wrong Origin | pass | direct HTTP request to the stub box |
| stub box refuses: targets from a web page Origin | pass | direct HTTP request to the stub box |
| stub box refuses: send with a wrong Origin | pass | direct HTTP request to the stub box |
| stub box refuses: send from a web page Origin | pass | direct HTTP request to the stub box |
| stub box refuses: send without the login cookie | pass | direct HTTP request to the stub box |
| stub box refuses: send with an Authorization header | pass | direct HTTP request to the stub box |
| stub box refuses: send of 33,554,433 bytes | pass | direct HTTP request to the stub box |
| no refused request reaches the daemon | pass | stub daemon request log |
| static rule blocks a top-level navigation before any allowlist | pass | receiver blocked event; server request log |
| set_allowlist [s1.localhost] | pass | receiver answer |
| agent signs in on its own first (old state to replace) | pass | page log of the agent tab |
| operator site writes every state kind | pass | page log and the report page's first script (operator side) |
| popup before the box login: targets answered 401 | pass | server request log; screenshot of the popup's note |
| operator logs in to the stub box | pass | server request log |
| popup lists the box's user (targets 200 with the login cookie) | pass | server request log (the GET carries no Origin: see C9 note) |
| send POST carries the sender Origin and the login cookie | pass | server request log |
| send of s1.localhost: 11 cookie kinds in the payload | pass | box-send payload summary (names and attributes) |
| receiver counts match the payload | pass | import answer vs the payload summary (the CryptoKey record is the one unsupported value) |
| old agent cookies of the domain removed (O19) | pass | import answer: cookies_removed |
| import closes the agent's tab of the origin | pass | import answer: tabs_closed |
| unsupported value reported by name | pass | import answer: errors |
| the site never sees the restore page | pass | server request log |
| partitioned cookie (CHIPS) of an http *.localhost site moves | **FAIL** | Cookie header and document.cookie on the agent side; import errors |
| agent sees the same nav_cookie (c_part: own row) | pass | Cookie header of the first request, operator report vs agent report |
| agent sees the same sub_cookie (c_part: own row) | pass | Cookie header on /sub (Path), operator report vs agent report |
| agent sees the same doc_cookie (c_part: own row) | pass | document.cookie at the first script, operator report vs agent report |
| agent sees the same local | pass | localStorage at the first script, operator report vs agent report |
| agent sees the same session | pass | sessionStorage at the first script, operator report vs agent report |
| agent sees the same IndexedDB (schema, versions, every C3 kind; the CryptoKey left out) | pass | IndexedDB read at the first script, operator vs agent |
| agent sees the same Cache Storage | pass | caches read at the first script, operator vs agent |
| old agent page storage gone (O19) | pass | agent report: no agent_old key, agent-old-db, agent-cache or c_agent_old |
| O13 link to an off-list host is blocked | pass | receiver blocked event; server log has no request for the target |
| O13 link page: off-list frames and subresources load | pass | page log (img, fetch, script, frame, frame navigation) and server log |
| O13 script to an off-list host is blocked | pass | receiver blocked event; server log has no request for the target |
| O13 script page: off-list frames and subresources load | pass | page log (img, fetch, script, frame, frame navigation) and server log |
| O13 form to an off-list host is blocked | pass | receiver blocked event; server log has no request for the target |
| O13 form page: off-list frames and subresources load | pass | page log (img, fetch, script, frame, frame navigation) and server log |
| O13 meta to an off-list host is blocked | pass | receiver blocked event; server log has no request for the target |
| O13 meta page: off-list frames and subresources load | pass | page log (img, fetch, script, frame, frame navigation) and server log |
| O13 redirect to an off-list host is blocked | pass | receiver blocked event; server log has no request for the target |
| O13 redirect page: off-list frames and subresources load | pass | page log (img, fetch, script, frame, frame navigation) and server log |
| O13 blank to an off-list host is blocked | pass | receiver blocked event; server log has no request for the target |
| O13 blank page: off-list frames and subresources load | pass | page log (img, fetch, script, frame, frame navigation) and server log |
| O13 popup to an off-list host is blocked | pass | receiver blocked event; server log has no request for the target |
| O13 popup page: off-list frames and subresources load | pass | page log (img, fetch, script, frame, frame navigation) and server log |
| O13 blank and popup open new tabs, and those are blocked too | pass | tab ids of the blocked events |
| set_allowlist with the same list closes tabs left on blocked pages | pass | receiver answer |
| allowlist change closes the off-list tab | pass | receiver answers (closed) and the s2 page's pagehide beacon |
| agent's service worker answers the site's navigations | pass | page log (sw-ready, sw-page); the server never saw /sw-plain |
| import bypasses the site's service worker (Network.setBypassServiceWorker) | pass | import answer; the worker's own log never shows the restore URL |
| sw_removed setup: the worker answers while listed; the list then drops its host | pass | page log (sw-ready, sw-page, link-ready); receiver answers |
| a removed host's service worker does not answer a link navigation (the block holds) | pass | receiver `blocked` event; no worker log; no request for the page |
| a 30 MiB send imports | pass | box-send (bytes, import answer) and the agent page's IndexedDB count |
| a 33 MiB send is refused in the sender, naming the database | pass | server log has no send POST; screenshot of the popup's text (read by eye) |

Final-review case I1 (`sw_removed`), run alone on the same day with `run.sh up`, then the cases
`link sw_removed`, then `run.sh down`. The case lists `sw.localhost`, lets the worker of
`www.sw.localhost` register and answer a navigation, moves the tab to an allowed page
(`www.s1.localhost/link`) with a link to `www.sw.localhost/sw-plain`, drops `sw.localhost` from the
list, and clicks the link:

| Receiver | Result | How measured |
| --- | --- | --- |
| before the fix (head `650d624`) | **FAIL: the removed host's worker answered the link** | no receiver `blocked` event; the worker's own log (`sw-fetch`, `sw-page`); screenshot shows the worker's page at `sw.localhost:8771/sw-plain` |
| with the fix (`browsingData`: every service worker removed when the list loses an entry) | pass | receiver `blocked` event for `www.sw.localhost`; no worker log; no request for the page; screenshot shows "www.sw.localhost is blocked", `ERR_BLOCKED_BY_CLIENT` |

The setup check of the case passed in both runs (the worker controlled the page and answered a
navigation while its host was listed).

Also measured by hand on the same day (`RECEIVER=<folder> test/live/run.sh up`, then the cases `link` and
`static_block`):

| Case | Result | How measured |
| --- | --- | --- |
| Receiver loaded from a read-only folder | **does not load** | Chromium shows "Failed to load extension ... block-main-frame.json: Internal error while parsing rules" and runs with no receiver: no hello, no block (screenshot) |
| Receiver from a read-only folder that already holds `_metadata/` | **does not load** | the same; a fresh profile indexes the ruleset again |

## Findings for the contracts

These need a decision in the agentwatch plan; the extensions keep the
contracts as written.

1. **C9: the extension's GET carries no `Origin`.** Chromium 156 sends no
   `Origin` header on any GET from an extension page to a host that the
   extension holds a permission for (`Sec-Fetch-Site: none`), also with
   `credentials: "include"`, `mode: "cors"` or a custom header. Only the POST
   carries `Origin: chrome-extension://<id>`. So C9's EXTENSION check on
   `GET /api/browser/targets` refuses every real sender with 403. The stub here
   refuses a wrong `Origin` and accepts a missing one on that GET, and the send
   (POST) keeps the exact `Origin` check.
2. **C6: a partitioned cookie of an http `*.localhost` site is not set.** C6
   builds the set URL as `https://` for a Secure cookie. On an http secure
   context (`*.localhost`), the partition key's `topLevelSite` is
   `http://<site>`, and Chromium refuses: "partitionKey has a first party value
   for hasCrossSiteAncestor when the url and the topLevelSite are not first
   party". An `http://` URL works. A real (https) site is not affected, because
   a partitioned cookie is always Secure and its top-level site is then https.
3. **C7: the receiver folder must be writable by the agent's OS user.**
   Chromium writes `_metadata/generated_indexed_rulesets/` into the receiver
   folder at load. From a read-only folder the receiver does not load at all,
   and the agent Chromium runs with no block (see the table). agentwatch must
   keep the folder writable, and treat a missing hello as a failed start.
4. **C6 step 2:** `Network.setBypassServiceWorker` works only after
   `Network.enable` (the receiver now sends both).
5. **C5: a site's service worker answers a navigation before DNR sees it.**
   After its host left the allowlist, a link to that host loaded the worker's
   own page; the static block rule did not stop it (case `sw_removed`). The
   receiver now holds the `browsingData` permission and removes every service
   worker of the profile whenever the list loses an entry (and on the first
   `set_allowlist` after its own worker starts), before it closes the tabs. A
   failed removal fails the `set_allowlist` call.

The live test also found three bugs in the extensions, fixed with unit tests:

- the first send of a site never started, because Chrome closes the popup when
  it shows the permission dialog (the popup now leaves the send in
  `storage.session`; the worker runs it after the grant);
- object values in IndexedDB lost their key order, because Chrome sorts the
  keys of an `executeScript` result (the page read is now one JSON string);
- a site's service worker answered the restore page (see item 4).
