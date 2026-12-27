---
name: keep-going
description: Resume this T3 Code thread by itself after a usage limit cut it off. Use when the user says "keep going", "auto-resume" or "continue after the limit", or asks for long work that must not stall when the ChatGPT usage limit is reached. Also use to look up how much Codex usage is left and when it resets.
---

# Keep going

T3 Code does not tell you how much usage is left, and the error at the limit has no reset time. `scripts/limits.mjs` looks both up. Schedule a "continue" message for the reset before you start, because at the limit it is too late.

## Start

1. Run `node <folder of this skill>/scripts/limits.mjs`. It prints one line per limit (5 hours, a week, or both, depending on the plan) with the used share, the reset and `runAt`, five minutes after the reset. The last line has the interval for the backup. If a sandbox blocks it, run it again with escalated permissions.
2. Create the scheduled tasks with `schedule_task` from the T3 Code tools, all with `bindToCurrentThread: true`, `sendMode: "auto"` and the prompt below. Never use `queue`: T3 Code holds queued messages back after a limit, and skips the backup while one waits.
   - One per limit: `Keep going at the <5 hour or weekly> reset: <work>` with `{"type": "once", "runAt": "<runAt of that limit>"}`
   - `Keep going, backup: <work>` with `{"type": "interval", "everyMs": <everyMs>}`, for resets that come early and limits that the script cannot see. If the script failed, use only this one, with `3600000`.
3. Call `schedule_task` again for each with its `scheduledTaskId`, to put all IDs into every prompt.
4. Tell the user in one or two lines how much of each limit is used, when it resets and when the thread will continue.

Have at most one of each per thread. If you already made them here, update them. If `schedule_task` is missing, say that this only works in T3 Code and go on with the work.

Prompt:

> Automatic message from the keep-going skill (scheduled tasks `<all IDs>`).
>
> 1. If the work is finished, if only the user can take the next step, or if the user stopped the last turn, delete these tasks with `delete_scheduled_task` and stop.
> 2. Otherwise run `node <absolute path>/limits.mjs`. For each limit it prints, set the `runAt` of its task to the printed value, and create the task as before if it is gone. If an ID changed, put the new one into all of these prompts.
> 3. If you were in the middle of work, carry on exactly as before. If a limit cut you off, look at the current state (files, `git status`, running commands) and continue where the work stopped. Never start work the user did not ask for.

## While you work

- Work exactly as you would without a limit. Do not hurry, shorten the work, skip checks or choose a simpler solution to save usage: a cut-off costs only time, as the thread continues with everything it knows.
- Do not check the limits in between. The scheduled messages take care of the next reset.
- After a cut-off, check whether something with effects outside the checkout, such as a push, a message or a release, already happened before you repeat it.

The script shows the usage of the whole plan for the login in `~/.codex`. T3 Code can have a lower limit of its own, a share of the same weekly usage, that the script cannot see. If the work stopped although the script shows usage left, tell the user to look at "App limits" in ChatGPT under Settings > Usage.

## Stop

Delete all of these tasks with `delete_scheduled_task` as soon as the work is finished, only the user can take the next step, or the user tells you to stop. Tasks left behind start turns that use up the limit. If the user's answer lets the work go on, do "Start" again.
