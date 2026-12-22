# Morning report: 2026-12-21 20:14 IST

The sun is up, and your overnight shift is finished after 420 minutes. Starting at 2026-12-21 20:14 IST, we processed 202 batches and 5050 test runs while logging 3 errors and 16 model calls. We tracked down 5 flaky tests and verified 5 fixes across the board.

**Result:** the night finished its full time after 7 h 00 min (2026-12-21 20:14 IST to 2026-12-22 03:14 IST): 202 batches, 5050 test runs, 5 flaky tests, 5 fixes verified, 0 rejected, 16 model calls (plus 1 for this report), 3 errors, 0 interruptions.

## Flaky tests

| Test | Cause | Failure rate before | After the fix | Branch |
| --- | --- | --- | --- | --- |
| async-race | Race condition caused by concurrent read-modify-write operations where both adjustStock calls read the initial stock level before either writes back, leading to a lost update | 30% (302 of 1010 runs failed) | verified: 50 of 50 runs passed | fix/async-race |
| date | Calling currentSecond() twice across a network delay allows the clock to tick over to the next second before the reference string is constructed. | 25% (251 of 1010 runs failed) | verified: 50 of 50 runs passed | fix/date |
| random-order | Race condition caused by pushing asynchronous lookup results into an array inside Promise.all, where faster responding network requests append their results out of order. | 29% (297 of 1010 runs failed) | verified: 50 of 50 runs passed | fix/random-order |
| shared-state | Concurrent tests are sharing the same module-level global cart state in shared-cart.ts and interfering with each other's asynchronous calls. | 24% (245 of 1010 runs failed) | verified: 50 of 50 runs passed | fix/shared-state |
| timing | The export job uses a random network delay between 20ms and 105ms, but the test waits for a fixed duration of 80ms, causing assertions to fail when the random delay exceeds 80ms. | 29% (290 of 1010 runs failed) | verified: 50 of 50 runs passed | fix/timing |

## What went wrong

- 2026-12-21 20:15 IST: model error (other): Model provider google:gemini-3.5-flash-lite failed: 503 [{ "error": { "code": 503, "message": "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.", "status": "UNAVAILABLE" } } ]
- 2026-12-21 20:18 IST: model error (network): Model stream stalled: Model provider google:gemini-3.5-flash-lite sent no first byte of its streamed answer within 60 s (firstByteTimeoutMs). Send the turn again, or pick another model. To wait longer, raise firstByteTimeoutMs on the provider or set OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS (milliseconds; 0...
- 2026-12-21 23:16 IST: model error (other): Model provider google:gemini-3.5-flash-lite failed: 503 [{ "error": { "code": 503, "message": "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.", "status": "UNAVAILABLE" } } ]

## What needs you

- Review branch `fix/async-race` (fix for async-race, commit b7ea4309496e94712eafa84695389dcd3b085b3c), then merge or discard it.
- Review branch `fix/date` (fix for date, commit 5ca6beee73d0d7083893696695aaa28af4d3de21), then merge or discard it.
- Review branch `fix/random-order` (fix for random-order, commit 2932e9bcd45a8bdfe4e1c3fc1599abb704af0c07), then merge or discard it.
- Review branch `fix/shared-state` (fix for shared-state, commit ad9a4041f3f684298f554f3f4c0763c55eab8545), then merge or discard it.
- Review branch `fix/timing` (fix for timing, commit eb57296707cd0da4428b7b30dfdc0e2850e67751), then merge or discard it.
