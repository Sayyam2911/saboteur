# The morning report of 23 December 2026

This is the report Saboteur left after its unattended run of 6 hours 44 minutes on a fork of ChartDB. The [run log](../runs/4047d149-111a-4c87-a464-48d38a0385e5/run.log) has every step.

## The city

Every tower is a file. Orange means planted bugs still slip through, and blue means the tests now catch them. The tests caught 17% of the planted bugs before the run and 78% after it.

![78% of planted bugs now get caught, up from 17%](images/report-top.png)

## Possible real bugs

Saboteur flagged eight. The report calls them real bugs, but no person has confirmed them yet.

![The first two of the eight possible real bugs](images/report-bugs.png)

## The night

![Timeline from 13:42 to 20:26: pull requests, planting, hunting on main and wrap-up](images/report-timeline.png)

## What went wrong

- Saboteur couldn't open main's pull request, because the description listed every test and was too long for GitHub. The tests were safe on their branch, and [the pull request](https://github.com/Sayyam2911/chartdb/pull/23) was opened by hand afterwards.
- The final SonarQube check on main was skipped, because the request was too long.
- 3 of 408 Tirion sessions failed. Two were retried, and one file was left out.
- The comments on two pull requests didn't mention the possible real bugs found there.

The length and comment problems have been fixed in the code since then.
