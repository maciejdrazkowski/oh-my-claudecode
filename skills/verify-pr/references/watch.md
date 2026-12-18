# Watch gate

`omc verify-pr watch-gate <n> --repo <owner/repo>` polls the PR through `gh pr view --json state,headRefOid`.
The interval is 120 s, or `OMC_VERIFY_PR_WATCH_INTERVAL_S` seconds when that variable is set to a positive whole number.
It prints only:

- `resync <sha>`: a head that needs a round. The head becomes in-flight.
- `stop merged` or `stop closed`: the PR is no longer open. The gate removes its state and claim files and exits 0.

Silence means nothing changed. Silence starts no turn. Start the gate under the Monitor tool so that each printed line wakes the session.
Monitor ends a background command after its own time limit (5 min by default, 30 min at most) and sends one notice. After that
notice, start the gate again with the same command: the state survives. After `stop` do not start it again.

State: `<omc state root>/state/verify-pr-watch/<n>.json` with `pr`, `registrationNonce`, `seq`, `verifiedHeads`,
`inFlightHeads`, `deferredHeads`, `retriedHeads`. `verifiedHeads` entries carry a `verdict`: `merge-ready`, or
`inconclusive-final`. Writes go through the file lock. A state body that holds only identity keys is refused.

A head that moves while a round is in flight is deferred. When `--complete <sha>` ends the round, the next poll
resyncs the current head if it is not verified yet; the deferred heads older than it are dropped.

Operations (on the same command, without a poll):

- `--start`: register a new round and print its sequence number. Refused with exit code 3 and `babysit owns PR <n>` when babysit
  holds an active takeover of the PR (`omc:takeover` in the pr-fleet registry).
- `--complete <sha> [--verdict merge-ready|inconclusive]`: end the round of an in-flight head. `merge-ready` (the default) verifies it.
  The first `inconclusive` gives the head one more `resync`; a second `inconclusive` records `inconclusive-final`, and the head is not resynced again.
- `--release`: give the in-flight heads back so the next poll resyncs them. With `--reset-cursor` the verified and retried heads are forgotten too.
- `--restart`: clear the in-flight and deferred heads.

Ownership: the gate holds `<n>.owner.json` for its lifetime. A second gate for the same PR exits with code 3.
Use `--once` to poll one time and exit.
