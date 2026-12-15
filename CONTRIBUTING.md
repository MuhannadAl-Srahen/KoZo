# Contributing to KoZo

Thanks for helping. Fixes, small features and better wording are all welcome. For something big, open an issue first so we can agree on it before you spend the time.

KoZo is MIT licensed, so your code is shared under the same license. The KoZo name and logo are trademarks (see [TRADEMARKS.md](TRADEMARKS.md)).

## Set up

You need Windows 10 or 11, [Node.js](https://nodejs.org/) 20 or newer and [Bun](https://bun.sh/).

```bash
git clone https://github.com/MuhannadAl-Srahen/KoZo.git
cd KoZo
bun install
bun run rebuild   # the SQLite module, built for KoZo's Electron
bun run dev       # Vite and Electron; KoZo restarts when a file in electron/ changes
```

- The development copy uses your real KoZo profile (`%APPDATA%\KoZo`). The tests never do: each one runs KoZo on a throwaway profile.
- VS Code's terminal sets `ELECTRON_RUN_AS_NODE=1`. Run Electron there through `env -u ELECTRON_RUN_AS_NODE`, or `require('electron')` fails.

## Find your way

[CLAUDE.md](CLAUDE.md) is the map of the project: where everything lives, why it works the way it does, and the traps already found. Read the part about what you are changing before you change it.

- `electron/`: the background process (CommonJS). Every request from the window goes through `electron/ipc.js`, and every one is also added to `electron/preload.js`.
- `src/`: the window (React and Vite).
- `scripts/`: tests and tools. None of it ships in the installer.

## Test your change

Run the tests that cover what you touched, once, when the change is done:

| What you changed | Run |
|---|---|
| Pure logic (parsers, rules, anything without Electron) | `node scripts/test-parsers.js` |
| Backups, restore points, the second copy | `node scripts/test-backup-copy.js` |
| Anything in the window | `bunx vite build`, then the smoke parts below |
| How a page or feature behaves | `SMOKE_ONLY=<parts> bunx electron scripts/smoke-test.js` |

The smoke test runs the real app with a pretend library and a pretend Steam folder, and never reads or writes your own. Its parts are listed in CLAUDE.md under Commands (for example `library`, `gamelist`, `upcoming`, `backups`, `tray`).

**Add a test for what you fixed:** a check in `scripts/test-parsers.js` for pure logic, or one in the smoke part it belongs to for behaviour. Every check has a name a person can read in a failure line ("Backups: the newest backup is on disk again").

When you open a pull request, GitHub runs everything above (the full smoke test, about 9 minutes) on Windows. The first time you contribute, a maintainer has to approve that run.

## House rules

These come from real bugs and from how KoZo talks to players.

- **Nothing heavy on the background process.** It also draws the window, so any wait there freezes KoZo (issue #55). Read files with `fs.promises`, give the window a turn in long loops (`electron/lib/yieldEvery.js`), and put real work in a worker thread. A freeze over 0.3 s is logged, and one over 0.7 s says where it happened.
- **Nothing during a game.** Disk work and new processes wait for it to end: `processWatcher.runWhenIdle`.
- **Never put a path or a name inside a PowerShell or cmd command.** Pass it as an environment variable (`electron/lib/psLaunch.js`).
- **Players never need a key or an account** for anything KoZo can do without one.
- **Privacy:** KoZo sends nothing about a player anywhere unless they ask it to. A new kind of private value in the log needs a case in `redact` (`electron/lib/reportText.js`).
- **Words players see:** short, plain sentences. No long dashes. Games with no launcher are "games with no launcher", never "cracked". Don't call KoZo free.
- **Requests from the window** always come back as `{ ok, data }` or `{ ok, error }` (`handle()` in `electron/ipc.js`), so check `res?.ok`.
- **When behaviour changes, update CLAUDE.md** in the same pull request, saying what changed and why.
- **Leave the version and the release notes alone** (`package.json` `version`, `build/release-notes.md`). Releases are made by the maintainer.

## Your pull request

- One change per pull request.
- Say what the problem was, its cause, and what you changed. Asuka's #59 is a good example.
- Say which tests you ran, and add a screenshot or a short clip for anything you can see.

## Found a bug, or have an idea?

In KoZo, Settings > About has **Report a problem** and **Suggest a feature**. They open a GitHub issue already filled in, with KoZo's version and, for a problem, the recent warnings and freezes from its log (names, folders and accounts taken out). Nothing is sent until you press the button on GitHub.
