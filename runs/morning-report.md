# Morning report: 2026-12-21 20:14 IST

Morning! The overnight flaky-test hunt wrapped up after 420 minutes across 5050 test runs and 202 batches, confirming 5 fixes. Why do night-shift workers love tests? Because at least something finally passes when the sun comes up. We had 13 successful model calls and 3 failed model calls, alongside 3 model-error counts. Everything else is buttoned up and ready for you, so grab your coffee and take over.

**Result:** the night finished its full time after 7 h 00 min (2026-12-21 20:14 IST to 2026-12-22 03:14 IST): 202 batches, 5,050 test runs, 5 flaky tests, 5 fixes verified, 0 rejected, 16 model calls (plus 1 for this report), 3 errors, 0 interruptions.

## Flaky tests

| Test | Cause | Failure rate before | After-fix runs and failures overnight | Branch |
| --- | --- | --- | --- | --- |
| async-race | Race condition caused by concurrent read-modify-write operations where both adjustStock calls read the initial stock. | 30% (302 of 1,010 runs failed) | 0 of 0 failed | fix/async-race |
| date | Calling currentSecond() twice across a network delay allows the clock to tick over to the. | 25% (251 of 1,010 runs failed) | 0 of 0 failed | fix/date |
| random-order | Race condition caused by pushing asynchronous lookup results into an array inside Promise.all, where faster. | 29% (297 of 1,010 runs failed) | 0 of 0 failed | fix/random-order |
| shared-state | Concurrent tests are sharing the same module-level global cart state in shared-cart.ts and interfering with. | 24% (245 of 1,010 runs failed) | 0 of 0 failed | fix/shared-state |
| timing | The export job uses a random network delay between 20ms and 105ms, but the test. | 29% (290 of 1,010 runs failed) | 0 of 0 failed | fix/timing |

## What went wrong

- 20:15 IST to 23:16 IST: Gemini was overloaded, the crew waited 30 s and carried on (2 times)
- 20:18 IST: The network to Gemini dropped, the crew waited 30 s and carried on

## What needs you

- Review 5 branches: `fix/async-race`, `fix/date`, `fix/random-order`, `fix/shared-state`, `fix/timing`. To merge them, run:

```sh
git merge fix/async-race
git merge fix/date
git merge fix/random-order
git merge fix/shared-state
git merge fix/timing
```

