# 9. Open questions

| # | Question | How we'll answer it |
|---|---|---|
| 1 | Does Tirion run with the chosen model (Gemini 3.8 Flash; first planned with Muse Ember 1.1), and how good is it at this job? | Try a hello-world agent first. Then measure the kill rate on 10 to 20 survivors of the sample project. Prior research found the model matters most: 95% of survivors killed with Claude Sonnet 4.6, 62% with Devstral, 26% with Llama 3.3 70B |
| 2 | How exactly does an Omega step start a Tirion session, pass it a role's instructions and file permissions, and read its result? | Read both projects' docs and build the smallest example |
| 3 | How long does one SonarQube Cloud analysis take, and what are the free plan's analysis limits? | Time it on the sample project |
| 4 | How long does one job take on average? | Time 10 jobs on the sample project; use it to pick a target project that takes 6–9 hours. Reference point: LLMutantKiller averaged about 180 s and $0.30 per mutant, which is roughly 120 mutants in 6 hours run one at a time |
| 5 | Which open-source project to fork as the demo target? | Choose once job timing is known |
| 6 | How to limit a run container's network to npm and GitHub | Docker network plus an egress proxy; confirm during build |
| 7 | Run container memory and CPU limits | Measure StrykerJS on the target |
| 8 | Demo: recorded or live, and the exact 3-minute script | Decide after the site is built. Settled so far: show a live agent, kill only the worker container |
| 9 | Visual design of the dashboard | When the site is designed, starting from the mockup |
| 10 | Build process under the rule that Saboteur is built with Tirion | Agree how specs are handed to Tirion and reviewed |
| 11 | Is an AI equivalence check worth adding before the first try? About 11% of survivors in prior research could never be caught; today Saboteur finds this only after a try and a second agreeing try | Count how many jobs end as possibly uncatchable on the sample project. If it is high, add a cheap Tirion role that compares original and mutant with comments stripped, treating "unsure" as catchable |
| 12 | Which logging and timeout patterns count as noise on the demo project? | Check the scan results of the chosen project and add its logger names to the settings |
