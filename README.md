# Night Shift Flaky Test Hunter

Flaky tests pass and fail on the same code, and they waste developer time: people re-run CI, hunt for causes by hand and stop trusting the suite. Night Shift hands that chore to a crew of agents. Overnight it runs your tests again and again to find the flaky ones, explains each cause, writes a fix on its own branch, proves the fix by running the test 50 times, and leaves a morning report.

Demo video: [Watch the 100-second demo](https://youtu.be/rKA6MZumPGg)

## How it works

```mermaid
flowchart LR
  R[Runner<br/>repeats the tests] --> D[Detective<br/>Omega agent, Gemini]
  D --> F[Fixer<br/>Tirion in a git worktree]
  F --> V{Verifier<br/>50 of 50 runs}
  V -- rejected, one retry --> F
  V -- accepted --> B[fix branch]
  B --> A[After-fix checks<br/>keep re-running the test]
  A --> P[Reporter<br/>Omega agent]
  R --> P
  P --> M[morning-report.md]
```

- **Runner** runs every test in `sample-app/flaky/` in batches (5 runs per test per batch) and counts passes and failures.
- **Detective** is an Omega agent on Gemini. It reads a failing test and its source and writes a short cause.
- **Fixer** runs Tirion in a separate git worktree and branch (`fix/<name>`). It gets at most 2 attempts per test.
- **Verifier** accepts a fix only if the test passes 50 of 50 runs and `sample-app/cart.test.ts` still passes.
- **After-fix checks** keep running accepted tests in later batches and flag a fix that fails again.
- **Reporter** is an Omega agent. It writes the opening of `morning-report.md`; the numbers and tables are built from the run log.

## Why it is safe to leave running

- **Durable state.** Progress is saved to `runs/night-state.json` and an event log, `runs/night.jsonl`.
- **Resume after a crash.** If the process dies before the night ends, running the same command again continues from the saved state (a `resume` event in the log).
- **Branches only, never merged.** Fixes live on `fix/<name>` branches in worktrees. Night Shift never merges; the report lists `git merge` commands for you to run after review.
- **Verifier rejection rules.** A fix is rejected if it changes no files, touches anything outside `sample-app/`, adds `skip`, `todo`, `retry`/`retries` or `Math.random`, removes `concurrency: true`, has fewer assertions, or fails any of the 50 runs or the cart test.
- **Tirion is sandboxed.** It runs with `--access workspace` and `--shell-sandbox required`, with no subagents, a 300 s timeout and at most 15 model requests per attempt.
- **Model call limits.** A gate allows at most 60 Gemini calls per night with at least 15 s between calls. Overloads and network errors are logged and waited out.
- **Honest reporting.** The report counts errors, interruptions and rejections, and does not claim success the log does not show.

## Results from night 1

Source: [`runs/night1/night.jsonl`](runs/night1/night.jsonl) and [`runs/night1/morning-report.md`](runs/night1/morning-report.md).

- **Length:** 7 h (420 min), 202 batches, 5,050 test runs, 5 flaky tests found.
- **Failure rate before the fix** (each test ran 1,010 times):

| Test | Failed before fix |
| --- | --- |
| async-race | 30% (302 of 1,010) |
| date | 25% (251 of 1,010) |
| random-order | 29% (297 of 1,010) |
| shared-state | 24% (245 of 1,010) |
| timing | 29% (290 of 1,010) |

- **Verification:** 5 fixes verified, 0 rejected. Each passed 50 of 50 runs on the first attempt (about 27 to 45 s each).
- **Model calls:** 16 during the night plus 1 for the report.
- **Errors handled:** 3 Gemini errors (2 overloaded, 1 network drop). The crew waited 30 s and carried on. 0 interruptions.
- **Caveat:** the report shows "0 of 0" after-fix runs for night 1, so no after-fix failures were measured that night.

**Pull-the-plug test:** a 15 minute run was killed twice and resumed both times, finishing 7 batches. See [`runs/plug-test/night.jsonl`](runs/plug-test/night.jsonl) (two `resume` events).

**After-fix results in the pull-the-plug run** ([`runs/plug-test/morning-report.md`](runs/plug-test/morning-report.md)): each of the 5 fixed tests was re-run 35 times and failed 0 of 35 (async-race, date, random-order, shared-state, timing).

## The sample app

The 5 flaky tests in `sample-app/flaky/` were **written on purpose for this hackathon**, each with a real bug in the code it tests:

- `async-race.test.ts`: two concurrent stock updates read the same starting value (read-modify-write race).
- `date.test.ts`: a receipt reads the clock twice around a network delay, so the second read can land in a new second.
- `random-order.test.ts`: lookups are pushed into an array inside `Promise.all`, so faster ones land first.
- `shared-state.test.ts`: concurrent tests share one module-level cart.
- `timing.test.ts`: the test waits a fixed 80 ms for an export job whose delay is random (20 to 105 ms).

## Setup

You need Linux or WSL2, Node 22.18 or later, and git.

1. Install Tirion: `curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh`
2. Install Omega, then set it up: `npm i -g @future-agi/omega` and `omega setup`
3. Run `tirion` and add a provider profile in its setup or under `/config`, Provider profiles.
4. `cp .env.example .env`, then set `GEMINI_API_KEY`, `NIGHT_SHIFT_TIRION_PROFILE` (your profile name) and `NIGHT_SHIFT_TIRION_MODEL` (the example uses `claude-sonnet-5-5`).
5. `npm install`
6. `npm test`

For other platforms see the [Tirion docs](https://www.tirioncode.com/docs/) and the [Omega repo](https://github.com/future-agi/omega).

`git` and `tirion` are found in these directories, in order: the directory of the running Node binary, `~/.local/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`. To use another location, set `NIGHT_SHIFT_GIT` or `NIGHT_SHIFT_TIRION` to the absolute path of the executable.

## Commands

```sh
npm test                          # unit tests and the sample cart test
npm run hunt                      # run the flaky tests in batches (3 by default) and flag flaky ones; no Detective
npm run night                     # full night (420 minutes by default): hunt, Detective, Fixer, after-fix checks, report
npm run night -- --minutes 15     # same, for 15 minutes
npm run fix -- --test date        # fix and verify one test from its Detective finding in runs/detective
npm run report                    # write runs/morning-report.md from the saved run state
```

## Merge gate (SonarQube)

Nothing merges into `main` until SonarQube's quality gate passes on its pull request. For each verified fix the gate:

1. pushes the fix commit to `gate/<name>` (`--force-with-lease`),
2. opens a pull request into `main` from that branch, or reuses the one that exists,
3. polls SonarCloud for the quality gate on that pull request every 20 s for up to 15 min (404, network errors and `NONE` count as pending),
4. squash-merges on `OK`; on `ERROR` or timeout it leaves the pull request open, and a failed merge is logged as `merge-failed` and the next fix goes on.

It needs `gh` signed in and `git push` access. `gh` is found like `git`, in fixed directories; set `NIGHT_SHIFT_GH` to its absolute path to override. The SonarCloud project comes from `NIGHT_SHIFT_SONAR_PROJECT` (default `AKSHAT200905_night-shift`).

```sh
npm run gate -- --fixes runs/fixes   # gate every verified fix, one at a time, in name order
npm run night -- --merge-gate        # run the gate right after each fix is verified (off by default)
```

The log is `gate.jsonl` in the parent folder of the fixes folder (`runs/night2/fixes` writes `runs/night2/gate.jsonl`); `night --merge-gate` writes `runs/gate.jsonl`. The morning report adds a "Merge gate (SonarQube)" section from that log, and open pull requests are listed under "What needs you".

## Pull-the-plug test

How it was tested:

1. Start from an empty `runs/` (move old state away), then run `npm run night -- --minutes 15`.
2. After batch 2 appears in `runs/night.jsonl`, close the terminal window.
3. Open a new terminal and run the same command, `npm run night -- --minutes 15`.
4. Check `runs/night.jsonl` for a `resume` event that lists the batches already done, then new batches continuing from there.
5. Let it finish. The morning report counts the interruptions.

Alternative to closing the window: from another terminal, kill it hard with `pkill -9 -f night-cli`, then run the same command again.

## Tools used

- **Tirion** was the main build tool, with Claude Sonnet 5.5. It is also part of the crew: the Fixer runs it headless in each worktree.
- **Omega** runs the agents.
- **Gemini 3.5 Flash Lite** powers the Omega agents (Detective and Reporter).
- **SonarQube Cloud** quality gate: [project overview](https://sonarcloud.io/project/overview?id=AKSHAT200905_night-shift).
- **Claude (claude.ai)** was used for planning, debugging help and reviewing prompts, not as the build tool.
- **Claude (claude.ai)** also edited the demo video: joining the clips, captions, title card and thumbnail.
- **ElevenLabs** generated the voice-over for the demo video.

## Limitations

- It has only been run on the planted sample app, not on a real codebase.
- Only 5 flaky tests, each with one known cause, so the fix rate says little about real flakiness.
- Night 1 recorded no after-fix runs ("0 of 0"), so long-term fix stability is unproven.
- Causes come from a small model and can be cut short or wrong; read the diff before merging.
- The Verifier limits fixes to `sample-app/` and the rules above; it cannot judge whether a fix is the right one.
- Needs Linux or WSL2, a Gemini key, and Tirion and Omega installed. Tested on one machine.
- One night of results; Gemini overloads can slow the Detective.

## License

MIT
