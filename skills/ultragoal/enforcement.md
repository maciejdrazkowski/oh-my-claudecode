## PreToolUse /goal guard

The PreToolUse guard blocks tool calls until it observes an active `/goal`. A `--claude-goal-json` snapshot reconciles the ledger only and does not satisfy the guard. When the handoff asks for `/goal`, ask the user to type it and wait: tool calls stay blocked until then.

## Iron Law

```text
NO STORY COMPLETE WITHOUT CHECKPOINT EVIDENCE; THE FINAL STORY ALSO NEEDS A CLEAN FINAL GATE
```

## Rationalization table

| Excuse | Reality |
|--------|---------|
| "The story works, so I can mark it complete now" | A story completes only through `checkpoint` with evidence. |
| "The final review had only minor notes" | A finding without a criterion or evidence is a caveat. A finding that cites one blocks the round: record it with `record-review-blockers`. |
| "The /goal snapshot is obvious, I can skip it" | The checkpoint carries the `--claude-goal-json` snapshot, which OMC checks for consistency. |
| "I can start another story while this one is blocked" | Only one story is active. Resume or finish it before starting another. |
| "The ledger does not matter, I know what is done" | The ledger is the durable state across sessions. Record every event. |

<!-- omc-lokalne: last story pointer -->
When finishing the last story, also follow the closing rule in the Whole-path run before done section below.

## Whole-path run before done

<!-- omc-lokalne: whole-path run before done -->
When the goal concerns effectiveness or the behavior of the whole configuration, the goal's first story is a whole-path run on 1-3 real items in every promised configuration, with a numeric threshold written down before the run. Done is the result of that run against the threshold; merging and green lane tests are a precondition, not done. Paid measurement starts only after a probe that the studied variable works (at least one call of the studied tool per model call), and stops at the first evidence that it does not work. Without such a run, the state is described as unmeasured. The last story of an effectiveness goal is not closed without the recorded result of that run against the threshold.

## Terminal State

```text
This phase is complete ONLY when `omc ultragoal status` ends with `ultragoal: DONE (all stories resolved)`, or when the review-blocker cap `OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS` is reached and the remaining blockers are handed to the user.
After DONE, invoke `verify` to check the aggregate `/goal` condition against current evidence before reporting completion. After a cap hand-off, report the remaining blockers and stop.
```
