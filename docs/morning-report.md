# The morning report of 23 December 2026

This is the report Saboteur left after its unattended run of 6 hours 44 minutes on a fork of ChartDB. The [run log](../runs/4047d149-111a-4c87-a464-48d38a0385e5/run.log) has every step.

![Scrolling through the whole morning report, from the city turning blue to the next shift](images/report-scroll.gif)

Every tower in the city is a file. Orange means planted bugs still slip through, and blue means the tests now catch them. The tests caught 17% of the planted bugs before the run and 78% after it.

The report calls the eight bugs it found real, but no person has confirmed them yet.

## What went wrong

- Saboteur couldn't open main's pull request, because the description listed every test and was too long for GitHub. The tests were safe on their branch, and [the pull request](https://github.com/Sayyam2911/chartdb/pull/23) was opened by hand afterwards.
- The final SonarQube check on main was skipped, because the request was too long.
- 3 of 408 Tirion sessions failed. Two were retried, and one file was left out.
- The comments on two pull requests didn't mention the possible real bugs found there.

The length and comment problems have been fixed in the code since then.

## The full page

This is the same report as one long image. Both the image and the GIF are joined from screen recordings and screenshots of the report.

![The full morning report on one page](images/report-full.png)
