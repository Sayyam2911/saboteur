# 9. Open questions

| # | Question | How we'll answer it |
|---|---|---|
| 1 | Does Tirion run with Muse Ember 1.1? | Try a hello-world agent with that model before building the engine |
| 2 | How exactly does an Omega step start a Tirion session, pass it a role's instructions and file permissions, and read its result? | Read both projects' docs and build the smallest example |
| 3 | How long does one SonarQube Cloud analysis take, and what are the free plan's analysis limits? | Time it on the sample project |
| 4 | How long does one job take on average? | Time 10 jobs on the sample project; use it to pick a target project that takes 6–9 hours |
| 5 | Which open-source project to fork as the demo target? | Choose once job timing is known |
| 6 | How to limit a run container's network to npm and GitHub | Docker network plus an egress proxy; confirm during build |
| 7 | Run container memory and CPU limits | Measure StrykerJS on the target |
| 8 | Demo: recorded or live, and the exact 3-minute script | Decide after the site is built. Settled so far: show a live agent, kill only the worker container |
| 9 | Visual design of the dashboard | When the site is designed, starting from the mockup |
| 10 | Build process under the rule that Saboteur is built with Tirion | Agree how specs are handed to Tirion and reviewed |
