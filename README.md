# arca-cleaner

Archive, then delete, every arca.live post written under one of your (old)
nicknames. Built for one-shot, long-running use: it is slow on purpose, resumes
from where it stopped, never deletes anything it has not archived, and stops to
ask for a human when the site shows a challenge.

## How it works

```
discover ──▶ for each post: archive ─▶ check ─▶ delete (--yes) ──▶ verify ──▶ report
```

1. **discover** — walks `https://arca.live/b/<search-board>?target=nickname&keyword=<nickname>&p=N`
   (`breaking` aggregates every channel) until an empty page and stores each
   post whose author is _exactly_ `<nickname>` in SQLite (`status = discovered`).
2. **archive** — for each discovered post, opens it in your Chrome, scrolls so
   lazy media loads, and writes `data/archive/<channel>/<id>/`:
    | file                                                                     | what                                                                                     |
    | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
    | `index.html`                                                             | offline-viewable page: scripts stripped, site CSS inlined, media rewritten to `./media/` |
    | `page.mhtml`                                                             | Chrome's own single-file snapshot (open it in Chrome)                                    |
    | `screenshot.png`                                                         | full-page screenshot                                                                     |
    | `raw.html`                                                               | the DOM exactly as rendered                                                              |
    | `post.json`                                                              | title, author, dates, stats, content html/text, comments, media manifest                 |
    | `media/`                                                                 | every image / video / poster / avatar, plus `orig_*` originals (`data-originalurl`)      |
    | The JSON is also stored in `data/archive.db` (`posts.json`) with an FTS5 |
    | index for searching. Status becomes `archived`.                          |
3. **delete** (only with `--yes`). Each post is deleted **right after its
   own archive is written**, not after the whole archive phase, so deletion
   starts immediately. A run that `run --yes` picks up also first deletes
   any backlog archived by earlier runs without `--yes`. Before deleting,
   the tool re-checks two things:
    - the archived author equals `--nickname`
    - the archive is complete: `post.json`, `index.html`, `screenshot.png`,
      `raw.html` exist, and no media download failed

    If the archive is incomplete, the post is held back and re-archived on
    the next pass (signed media URLs are refreshed). After 5 tries it goes to
    `failed`; `--allow-missing-media` lets it through. To delete, the tool
    opens `/b/<channel>/<id>/delete`, presses the site's own button, then
    re-opens the post and requires that it is gone before marking `deleted`.
    Errors are retried (up to 5 attempts, then `failed`).

4. **verify** — re-runs discover; anything still listed is reset to
   `archived` for another pass.
5. **report** — `data/report-<nickname>-<timestamp>.md` + `.json`.

All interaction goes through an already-running, logged-in **headful Chrome**
(`--remote-debugging-port`) via puppeteer-core. No cookies are copied, no
TLS fingerprint is faked — the site sees a normal browser session.

## Pacing and captchas

arca.live answers fast or bulk browsing with its own bot check: a
"🙏 봇을 아십니까? 비정상적인 접속을 감지했습니다" page, an **hCaptcha** served as
HTTP 429. Nickname-search listings can trigger it during repeated requests.
The tool uses pacing and recovery to handle these challenges:

- **One pacer for every request.** Each arca.live page load goes through a
  single pacer. Random gaps: 45–90 s between listing pages, 20–45 s between
  post/delete pages, 1–3 s between media files. There is also a 10–20 min
  break roughly every 25 page loads.
- **Adaptive slowdown.** Each captcha or 429 doubles every delay (up to ×8).
  The multiplier only comes back down after 60 clean page loads in a row. It
  is saved in `data/pacer.json`, so restarting right after a captcha does not
  reset it to full speed.
- **Captcha handling.** The tool rings the terminal bell, brings the tab to the
  front and waits up to 10 min for you to solve it. Unsolved by then, it leaves
  the site (`about:blank`), cools down for 25–40 min (× the slowdown) and
  tries again. An unattended overnight run slows down instead of getting stuck.
  If you get logged out, it waits for you in the same way.
- **Resumable discovery.** Listing progress is saved after every page. An
  interrupted walk resumes at the next page, and a completed one is not
  repeated. `--rediscover` forces a fresh walk.

**If the account is currently flagged**, every page shows the bot check, even
page 1. Open any arca.live page in the debugging Chrome, solve the hCaptcha
once, and wait a while (an hour or more) before starting.

## Setup

```sh
# 1. a Chrome with the account logged in, started with a debugging port
google-chrome --user-data-dir=/tmp/arca --remote-debugging-port=9223
#    log in as the account that owns the posts, then leave the window open
#    (it can sit on another workspace; do not close it)

# 2. deps
pnpm install            # or: nix develop, then pnpm install
```

Node ≥ 24 is required (the source is run directly as TypeScript — no build
step). `nix develop` provides a suitable node + pnpm.

Archives are created locally when you run the tool; no personal sample
archives are included in the repository.

## Run

```sh
# dry pass: find + archive, no deletion
pnpm start -- run --nickname "YourNickname"

# look at data/archive/... and data/report-*.md, then the real thing:
pnpm start -- run --nickname "YourNickname" --yes
```

Only one run per data dir: a second one refuses to start, because two runs
sharing the Chrome double the request rate. Ctrl-C stops after the
current post; press it twice to quit at once. Either way, nothing is lost.

`run` is resumable: re-running skips what is already archived/deleted and
retries transient failures. Leave it in a tmux session.

Rough duration for ~350 posts at the default pacing, with no slowdowns:

| step                                                             | estimate |
| ---------------------------------------------------------------- | -------- |
| discover (~15 listing pages)                                     | ~20 min  |
| archive (1 page load + media per post, plus breaks)              | ~8 h     |
| delete (delete page + "is it gone?" check per post, plus breaks) | ~14 h    |

Every captcha makes the remaining run slower until the multiplier decays.

Individual steps:

```sh
pnpm start -- discover --nickname "YourNickname"                # fill the queue
pnpm start -- archive  --nickname "YourNickname" [--limit 20]   # archive queued posts
pnpm start -- delete   --nickname "YourNickname" --dry-run      # list what would go
pnpm start -- delete   --nickname "YourNickname" --yes [--ids 1,2,3]
pnpm start -- verify   --nickname "YourNickname"                # what is still online?
pnpm start -- report   --nickname "YourNickname"
pnpm start -- status   --nickname "YourNickname"
pnpm start -- search   --query "example phrase"                 # FTS over title/content/comments
#   plain text = phrase match (≥3 chars, trigram index); FTS5 syntax ("...", AND/OR/NOT, *)
#   is passed through; short / unmatched queries fall back to a substring scan
```

Options:

| flag                    | meaning                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `--nickname <n>`        | exact author nickname (required)                                                                    |
| `--search-board <slug>` | listing to search; default `breaking` (all channels). Use a channel slug to restrict to one channel |
| `--limit <n>`           | process at most n posts this invocation                                                             |
| `--ids a,b,c`           | only these post ids                                                                                 |
| `--yes`                 | really delete                                                                                       |
| `--dry-run`             | delete: log what would be deleted / held back; changes nothing                                      |
| `--retry-failed`        | also pick up posts in `failed` state                                                                |
| `--force`               | archive: re-archive posts already `archived`/`skipped`                                              |
| `--rediscover`          | walk the search listing again from page 1 (default: resume, skip if completed)                      |
| `--profile <name>`      | comments: profile to walk (`Name`, `Name/12345678`, or a `/u/@…` URL)                               |
| `--max-passes <n>`      | comments: stop after n profile reloads (default 2000)                                               |
| `--allow-missing-media` | delete even if some media failed to download (default: hold the post back)                          |
| `--data-dir <dir>`      | default `./data`                                                                                    |

## Configuration

Settings come from four layers; later ones win:

```
built-in defaults  <  config.json  <  ARCA_* environment variables  <  CLI flags
```

`config.json` is read from the current directory, or from `--config <file>` /
`ARCA_CONFIG`. Start from the template:

```sh
cp config.example.json config.json   # then edit
```

Every key is optional. Times are in **seconds**, and ranges can be written
`[20, 45]`, `"20-45"` or a single number.

| key                         | default                 | meaning                                                                | env override                  |
| --------------------------- | ----------------------- | ---------------------------------------------------------------------- | ----------------------------- |
| `browserUrl`                | `http://localhost:9223` | DevTools endpoint                                                      | `ARCA_BROWSER_URL`            |
| `dataDir`                   | `data`                  | archive + database location (relative to the config file)              | `ARCA_DATA_DIR`, `--data-dir` |
| `nickname`                  | —                       | default for `--nickname`                                               | `ARCA_NICKNAME`               |
| `searchBoard`               | `breaking`              | default for `--search-board`                                           | `ARCA_SEARCH_BOARD`           |
| `profile`                   | —                       | default for `comments --profile`                                       | `ARCA_PROFILE`                |
| `pacing.listDelay`          | `[45, 90]`              | gap between search-listing pages                                       | `ARCA_LIST_DELAY`             |
| `pacing.pageDelay`          | `[20, 45]`              | gap between post / delete page loads                                   | `ARCA_PAGE_DELAY`             |
| `pacing.mediaDelay`         | `[1, 3]`                | gap between media downloads                                            | `ARCA_MEDIA_DELAY`            |
| `pacing.breakEvery`         | `25`                    | long break about every N page loads (±30%)                             | `ARCA_BREAK_EVERY`            |
| `pacing.breakLength`        | `[600, 1200]`           | long break length                                                      | `ARCA_BREAK`                  |
| `pacing.cooldown`           | `[1500, 2400]`          | cooldown after a captcha / 429 (× slowdown)                            | `ARCA_COOLDOWN`               |
| `pacing.maxSlowdown`        | `8`                     | cap on the adaptive multiplier                                         | `ARCA_MAX_SLOWDOWN`           |
| `pacing.decayAfter`         | `60`                    | clean page loads before the multiplier drops (÷1.5)                    | `ARCA_DECAY_AFTER`            |
| `challengeWait`             | `600`                   | how long to wait for you on a captcha before backing off (0 = forever) | `ARCA_CHALLENGE_WAIT_MS` (ms) |
| `navTimeout`                | `90`                    | page-load timeout                                                      | `ARCA_NAV_TIMEOUT_MS` (ms)    |
| `viewportWidth`             | `1300`                  | browser width for screenshots                                          | `ARCA_VIEWPORT_WIDTH`         |
| `allowMissingMedia`         | `false`                 | delete even if some media failed to download                           | `--allow-missing-media`       |
| `serve.host` / `serve.port` | `127.0.0.1` / `7710`    | viewer address                                                         | `--host` / `--port`           |

- **Typos are caught.** An unknown key is an error with a suggestion
  (`unknown key "pacing.listDelya" (did you mean "listDelay"?)`), and so is a
  malformed value. A misspelled setting can't silently fall back to its
  default.
- **Deleting can't be turned on from the file.** `--yes` exists only as a
  CLI flag, so a config file alone never deletes anything.
- **Changes need a restart.** Settings are read when a command starts. Every
  run logs the file it used and the effective pacing. Restarting is safe:
  progress and the slowdown multiplier are kept.

To start fresh after a long quiet period, delete `data/pacer.json` to reset
the slowdown multiplier.

## Comments

```sh
pnpm start -- comments --profile "YourNickname" --dry-run   # look first: archive the visible batch, list what would go
pnpm start -- comments --profile "YourNickname" --yes       # the real thing
```

arca.live has no "search comments by author", so the tool uses your
**profile page** as the index. `/u/@<name>` lists your ~15 most recent
comments, and deleting them reveals older ones:

1. **Load the profile** and read the "최근 작성 댓글" section.
2. **Snapshot each post** those comments are on into
   `data/comments/<channel>/<post>/<timestamp>/`: offline HTML, screenshot,
   `.mhtml`, media, and `post.json` with **every** comment. Busy posts split
   their comments over several pages (`?cp=N`), and all of them are loaded.
   Snapshots are never overwritten.
3. **Delete your comments on that post.** "Yours" means listed on your
   profile, or written by the same fixed nickname; either way the page must
   show a delete link. A post with many of your comments is cleared in one
   visit, including ones the profile hasn't reached yet.
4. **Verify** by reloading every comment page of the post. A comment counts
   as deleted only if it's gone from all of them; deleting can shift
   comments between pages.
5. **Reload the profile** and repeat until nothing deletable is left.

It stops by itself when:

- the profile shows no comments, or
- only undeletable comments remain at the top (e.g. no permission any more).
  Any older comments stay hidden behind them; they're listed in the report.
- 3 profile reloads in a row deleted nothing.

Without `--yes` only the visible batch is archived, because older comments
appear only after newer ones are deleted. Everything else is the same as for
posts: the same lock, pacer, captcha handling, Ctrl-C behaviour and
archive-integrity check before each delete. If the profile still lists a
"deleted" comment on two later reloads, the comment is retried.

`--profile` accepts `Name` (fixed nickname), `Name/12345678`, or a full
`/u/@…` URL, and can be set as `"profile"` in `config.json`.
`--max-passes <n>` caps the profile reloads (default 2000).

Comments are searchable in the viewer's **Comments** tab, which links to
each comment in its snapshot (`index.html#c_<id>`), and are included in
`status` and the report.

**Media the CDN refuses for good** (HTTP 403/404/410, e.g. an expired
signature baked into the page) is recorded as _unavailable at source_ in
`post.json`. It doesn't block deletion, since retrying can't fix it.
Transient download failures still do. This applies to posts too.

## Browsing the archive

```sh
pnpm start -- serve            # → http://127.0.0.1:7710/
pnpm start -- serve --port 9000 --host 127.0.0.1
```

A small local web viewer. It opens the database read-only, so it can run
alongside an active `run` (reload the page to see new posts).

- **Index page:** every archived post, newest first, each with a thumbnail,
  date, channel, category, views/upvotes/comments and a status badge
  (`deleted on site` / `still on site` / …).
- **Search:** title, content and comments. Matches are highlighted in the
  snippet. Plain words are matched as a phrase; FTS5 syntax works too
  (`"archive" OR "backup"`). One- or two-character queries fall back to a
  substring scan.
- **Filters:** channel, status, and sort (best match / newest / oldest).
- **Links per post:** the offline `index.html` archive, the full screenshot,
  `post.json`, the `.mhtml` (downloads; open it in Chrome), and the live URL.

Only files inside `data/archive/` are served, and only on localhost by
default.

## Post statuses

`discovered → archived → deleted`, plus `gone` (vanished before archiving),
`skipped` (author on the page ≠ nickname — archived but never deleted),
`failed` (site refused, e.g. a category that forbids deletion, or 5 errors).
`failed` rows are listed at the top of the report; fix and re-run with
`--retry-failed`.

## Testing on throwaway data

Replace `test-board` with a channel where you have permission to create test
posts, and `YourNickname` with the logged-in account's nickname.

```sh
pnpm start -- seed --board test-board --count 3                           # create dummy posts as the logged-in account
pnpm start -- run  --nickname "YourNickname" --search-board test-board    # archive only
pnpm start -- delete --nickname "YourNickname" --ids <seeded ids> --yes
```

`seed` posts via the real write form (DOM-level, no image upload — the editor's
upload button opens a native file picker that cannot be driven).

## Notes / gotchas learned while building

- The bot check is per account/IP and lasts for a while. Once it has
  triggered, even the first request after a pause gets it again, so solving
  it and then waiting matters more than retrying.
- `pnpm start -- …`: this pnpm version forwards the `--` to the script, and
  the CLI drops it. `pnpm start run …` works too.

- **Keep the Chrome window alive but anywhere.** When the window is on an
  inactive workspace Chrome never acknowledges synthetic mouse/keyboard events,
  so the tool only uses navigation + DOM-level clicks; those work regardless.
- Media URLs are signed (`?expires=…&key=…`, ~2 weeks) and the CDN has no CORS,
  so media is downloaded by navigating a helper tab to each URL and reading the
  response body.
- `/b/breaking/<id>` serves any post; the real channel slug comes from
  `<link rel=canonical>` and is what the archive directory and delete URL use.
- Posts in categories flagged "작성 후 수정/삭제 불가" cannot be deleted by anyone;
  they end up `failed` with the site's message.
- Comments are archived with the post (`post.json → comments[]`, FTS column
  `comments`). Deleting your comments on other people's posts is a separate,
  future step.
