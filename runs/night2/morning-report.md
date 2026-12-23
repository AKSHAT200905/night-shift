# Morning report: 2026-12-22 12:38 IST

Morning. Sleep is for people whose tests pass on the first try, but we got through 4875 test runs and verified 5 fixes over 420 minutes. There were 12 successful model calls and 1 failed model call, so not quite everything succeeded, but your flaky-test hunt finally ended. Have a great day and enjoy some well-earned coffee.

**Result:** the night finished its full time after 7 h 00 min (2026-12-22 12:38 IST to 2026-12-22 19:38 IST): 195 batches, 4,875 test runs, 5 flaky tests, 5 fixes verified, 0 rejected, 13 model calls (plus 1 for this report), 1 error, 0 interruptions.

**SonarQube quality gate:** Passed on main (checked 2026-12-23 12:01 IST, [project](https://sonarcloud.io/summary/overall?id=AKSHAT200905_night-shift))

## Flaky tests

| Test | Cause | Failure rate before | After-fix runs and failures overnight | Branch |
| --- | --- | --- | --- | --- |
| async-race | Concurrent stock adjustments read stale values, causing lost updates during asynchronous writes. | 31% (298 of 975 runs failed) | 0 of 970 failed | fix/async-race |
| date | Calling currentSecond twice across a network delay causes mismatched timestamps when seconds tick over. | 26% (250 of 975 runs failed) | 0 of 965 failed | fix/date |
| random-order | Pushing results into an array inside Promise.all causes race conditions based on network delays. | 29% (285 of 975 runs failed) | 0 of 960 failed | fix/random-order |
| shared-state | Concurrent test execution modifies shared global cart state, causing race conditions and test failures. | 22% (219 of 975 runs failed) | 0 of 960 failed | fix/shared-state |
| timing | The randomized network delay can exceed the 80ms sleep duration in the test. | 27% (262 of 975 runs failed) | 0 of 960 failed | fix/timing |

## Merge gate (SonarQube)

| Fix | Pull request | SonarQube result on the PR | Merged |
| --- | --- | --- | --- |
| async-race | [#1](https://github.com/AKSHAT200905/night-shift/pull/1) | Passed | yes |
| date | [#2](https://github.com/AKSHAT200905/night-shift/pull/2) | Passed | yes |
| random-order | [#3](https://github.com/AKSHAT200905/night-shift/pull/3) | Passed | yes |
| shared-state | [#4](https://github.com/AKSHAT200905/night-shift/pull/4) | Passed | yes |
| timing | [#5](https://github.com/AKSHAT200905/night-shift/pull/5) | Passed | yes |

## What went wrong

- 12:39 IST: Gemini was overloaded, the crew waited 30 s and carried on

## What needs you

Nothing needs you.
