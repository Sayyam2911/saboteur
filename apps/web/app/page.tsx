import Link from "next/link";
import { auth } from "@/auth.ts";
import { City } from "@/components/City.tsx";
import { NoxFlight } from "@/components/NoxFlight.tsx";
import { Nox } from "@/components/Nox.tsx";
import { signInProblem } from "@/lib/sign-in.ts";
import { Logo } from "@/components/Logo.tsx";
import { landingCity } from "@/lib/city.ts";
import { signInWithGitHub } from "./actions.ts";

// The landing page: "Every night, we plant bugs." (website design, night city). Hero city >
// manifesto > the swap > night clock > sunrise > house rules > "Go to bed."

const CLOCK = [
  { time: "01:00", title: "Plant", color: "#FF9A55", indent: "0%", text: "StrykerJS plants small bugs in main. All of it the first night, then only what changed." },
  { time: "01:35", title: "Hunt", color: "#FF9A55", indent: "6%", text: "For every bug your tests miss, Tirion writes one test. Three tries, each a fresh start." },
  { time: "05:50", title: "Pull requests", color: "#C3CADF", indent: "12%", text: "Same again for each open PR, only on the lines it changed. Tests go straight into the PR." },
  { time: "08:00", title: "Wrap up", color: "#7FA0FF", indent: "18%", text: "SonarQube checks every test. They merge into your real test files as one commit." },
  { time: "08:30", title: "Morning", color: "#7FA0FF", indent: "24%", text: "A pull request, ready for review, and a report that fits on one screen." },
];

const RULES = [
  { never: "Touch your app code", instead: "It only adds tests and comments. Real bugs get explained, with a fix in words." },
  { never: "Rewrite your tests", instead: "New tests sit next to yours. Nothing you wrote is edited or removed." },
  { never: "See your token", instead: "Your code runs in a sealed container. The GitHub token stays outside it." },
  { never: "Retry behind your back", instead: "Anything it couldn't finish waits on the dashboard until you decide." },
];

function Start({ signedIn, big = false }: { signedIn: boolean; big?: boolean }) {
  const style = big ? { minHeight: 56, fontSize: 18, padding: "18px 30px" } : undefined;
  if (signedIn)
    return (
      <Link href="/dashboard" className="btn btn-orange" style={style}>
        Open my dashboard
      </Link>
    );
  return (
    <form action={signInWithGitHub}>
      <button type="submit" className="btn btn-orange" style={style}>
        Watch my repo tonight
      </button>
    </form>
  );
}

export default async function Landing({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const problem = signInProblem((await searchParams).error);
  const session = await auth().catch(() => null);
  const signedIn = Boolean(session?.userId);
  const towers = landingCity();

  return (
    <main id="content" tabIndex={-1} style={{ background: "#04060D", minHeight: "100vh", overflow: "hidden" }}>
      <section className="hero">
        <City towers={towers} size={40} plate={760} variant="night" tilt style={{ left: "58%", top: "66%" }} />
        {/* The opening: Nox flies in over the city, then settles on watch at his corner. */}
        <NoxFlight />
        <Nox mood="watching" size={170} labelled className="nox-hide-sm hero-nox" />

        <div className="wrap nav">
          <Logo />
          <div className="navlinks">
            <a href="#night">The night</a>
            <a href="#morning">The morning</a>
            <a href="#rules">House rules</a>
            <a href="https://github.com/Sayyam2911/saboteur">GitHub</a>
            {signedIn ? (
              <Link href="/dashboard" className="btn btn-sm btn-ghost-night">
                Dashboard
              </Link>
            ) : (
              <form action={signInWithGitHub}>
                <button type="submit" className="btn btn-sm btn-ghost-night">
                  Sign in
                </button>
              </form>
            )}
          </div>
        </div>

        {problem ? (
          <div className="wrap" style={{ position: "relative", zIndex: 2 }}>
            <p role="alert" className="mono" style={{ margin: 0, fontSize: 14, color: "#FF9A55" }}>
              {problem}
            </p>
          </div>
        ) : null}

        <div id="top" className="wrap" style={{ position: "relative", zIndex: 1, paddingTop: 40, pointerEvents: "none" }}>
          <h1>
            <span>Every night,</span>
            <span className="accent">we plant bugs.</span>
          </h1>
        </div>

        <div className="hero-foot">
          <div className="wrap">
            <div className="hero-copy">
              <p>Saboteur slips small bugs into a copy of your code while you sleep. Every one your tests miss gets a new test that catches it. You wake up to a pull request.</p>
              <div className="row">
                <Start signedIn={signedIn} />
                <a href="#night" className="btn btn-ghost-night">
                  See one night
                </a>
              </div>
            </div>
            <div className="ticker" aria-label="Example of one planted bug">
              <div style={{ color: "#E9ECF6" }}>01:12:04  refunds.service.ts:88</div>
              <div>
                planted  <b>amount &gt;= paid</b>
              </div>
              <div>
                tests    <span className="warn">214 passed. Nobody noticed.</span>
              </div>
              <div>
                status   writing a test<span className="blink">_</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="manifesto">
        <span style={{ color: "#E9ECF6" }}>Coverage says the line ran.</span>
        <span style={{ color: "#A7B0CC" }}>It never says anyone checked.</span>
        <span style={{ color: "#747EA2" }}>So at 1:00 AM, we change one thing</span>
        <span style={{ color: "#7A84A6" }}>and wait to see who notices.</span>
      </section>

      <section id="night" className="swap">
        <div className="wrap">
          <div className="swap-meta">
            <span>src/refunds/refunds.service.ts, line 88</span>
            <span>planted 1:12 AM</span>
          </div>
          <div className="swap-code">
            <div className="old">if (amount &gt; paid)</div>
            <div className="new">
              if (amount <mark>&gt;=</mark> paid)
            </div>
          </div>
          <div className="facts">
            <div>
              <span className="n" style={{ color: "#FF9A55" }}>214</span>
              <span className="t">existing tests ran against the bug. All of them passed.</span>
            </div>
            <div>
              <span className="n">7 min</span>
              <span className="t">for Tirion to write a test that fails on the bug and passes on your code.</span>
            </div>
            <div>
              <span className="n" style={{ color: "#7FA0FF" }}>3 of 3</span>
              <span className="t">runs the Judge needed to see before it believed the test.</span>
            </div>
          </div>
          <pre className="codebox">{`it('allows a refund of exactly the amount paid', async () => {
  const order = await paidOrder({ total: 500 })
  await expect(refunds.create(order.id, 500)).resolves.toBeDefined()
})`}</pre>
        </div>
      </section>

      <section className="wrap clock">
        <h2>One night, five times on the clock.</h2>
        {CLOCK.map((c) => (
          <div key={c.time} className="clock-row" style={{ marginLeft: c.indent }}>
            <span className="time" style={{ color: c.color }}>
              {c.time}
            </span>
            <div className="what">
              <b>{c.title}</b>
              <span>{c.text}</span>
            </div>
          </div>
        ))}
      </section>

      <section id="morning" className="dawn">
        <div className="dawn-inner">
          <div style={{ display: "flex", flexDirection: "column", gap: 18, maxWidth: 900 }}>
            <span className="mono" style={{ fontSize: 14, color: "#FFE2CC" }}>
              08:30 AM
            </span>
            <h2>Good morning. 87% caught.</h2>
          </div>
          <div className="cards">
            <div className="card" style={{ left: 0, top: 70, width: "min(520px, 92%)", transform: "rotate(-4deg)", background: "#0D1224", color: "#fff", borderRadius: 26, padding: 34, boxShadow: "0 40px 80px rgba(13,18,36,.35)", flexDirection: "row", alignItems: "center", gap: 28 }}>
              <svg width="150" height="150" viewBox="0 0 172 172" role="img" aria-label="Catch rate up from 62 to 87 percent">
                <circle cx="86" cy="86" r="70" fill="none" stroke="#1F2A52" strokeWidth="12" />
                <circle cx="86" cy="86" r="70" fill="none" stroke="#7FA0FF" strokeWidth="12" strokeLinecap="round" strokeDasharray="382.6 439.8" transform="rotate(-90 86 86)" />
                <circle cx="86" cy="86" r="70" fill="none" stroke="#FF8A3D" strokeWidth="12" strokeLinecap="round" strokeDasharray="272.7 439.8" transform="rotate(-90 86 86)" />
                <text x="86" y="96" textAnchor="middle" fontFamily="var(--font-geist-sans), sans-serif" fontSize="40" fontWeight="300" fill="#FFFFFF">
                  87%
                </text>
              </svg>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <span style={{ fontSize: 22, lineHeight: 1.3 }}>Up from 62% last night.</span>
                <span style={{ fontSize: 15, color: "#A7B0CC" }}>52 new tests, 41 on main</span>
              </div>
            </div>
            <div className="card" style={{ right: "2%", top: 10, width: "min(440px, 88%)", transform: "rotate(3deg)", background: "#fff", padding: 30 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: "#B53D0A" }}>Possible real bug, proven by a failing test</span>
              <span style={{ fontSize: 26, lineHeight: 1.2, letterSpacing: "-0.01em" }}>Expired coupons still work until midnight.</span>
              <span className="mono" style={{ fontSize: 13, color: "#5A6180" }}>
                coupons.service.ts:42, PR #17
              </span>
            </div>
            <div className="card" style={{ left: "34%", top: 330, width: "min(460px, 90%)", transform: "rotate(-1.5deg)", background: "#fff", padding: 28 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: "#2448C9" }}>Pull request #23, ready for review</span>
              <span style={{ fontSize: 22, lineHeight: 1.3 }}>41 tests for 8 services. One commit. Nothing you wrote was changed.</span>
            </div>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 24, alignItems: "flex-end" }}>
            <p style={{ margin: 0, maxWidth: 520, fontSize: 19, lineHeight: 1.6, color: "#3B4260" }}>
              The whole night on one screen: what got caught, what slipped, and the two bugs that turned out to be real. Every number comes from the run&apos;s own records.
            </p>
            <Link href="/sample" className="btn" style={{ background: "#0D1224", color: "#fff", fontWeight: 500 }}>
              Open the sample report
            </Link>
          </div>
        </div>
      </section>

      <section id="rules" className="rules">
        <div style={{ maxWidth: 1360, margin: "0 auto" }}>
          <h2 style={{ marginBottom: 56 }}>A saboteur with house rules.</h2>
          {RULES.map((r) => (
            <div key={r.never} className="rule">
              <s>{r.never}</s>
              <span>{r.instead}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="cta">
        <div style={{ maxWidth: 1360, margin: "0 auto", display: "flex", flexDirection: "column", gap: 40, alignItems: "flex-start" }}>
          <h2>Go to bed.</h2>
          <div className="row" style={{ gap: 28 }}>
            <Start signedIn={signedIn} big />
            <span style={{ fontSize: 16, color: "#8D97B8", maxWidth: 380, lineHeight: 1.5 }}>Public TypeScript repos with Jest or Vitest. Free and open source.</span>
          </div>
          <div className="foot">
            <span>Built on Omega and Tirion, with StrykerJS and SonarQube Cloud, for the WeMakeDevs Night Shift.</span>
            <a href="https://github.com/Sayyam2911/saboteur">github.com/Sayyam2911/saboteur</a>
          </div>
        </div>
      </section>
    </main>
  );
}
