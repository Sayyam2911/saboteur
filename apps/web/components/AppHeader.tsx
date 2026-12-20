import * as Q from "@saboteur/db";
import { City } from "@/components/City.tsx";
import { Logo } from "@/components/Logo.tsx";
import { NavLinks } from "@/components/NavLinks.tsx";
import { Nox, type NoxMood } from "@/components/Nox.tsx";
import { NightShiftToggle } from "@/components/NightShiftToggle.tsx";
import { landingCity } from "@/lib/city.ts";
import { db } from "@/lib/db.ts";
import { requireUser } from "@/lib/session.ts";
import { nightShift } from "@/lib/shift.ts";
import { signOutAction } from "@/app/actions.ts";

// The dashboard's night band: the top bar over night ink, a big thin title, a small city turning
// in the corner and a hand-written note. `day` gives just the top bar on paper (report pages).

interface Props {
  day?: boolean;
  eyebrow?: string;
  title?: React.ReactNode;
  lede?: React.ReactNode;
  note?: string;
  children?: React.ReactNode;
  /** Nox in the band's empty space, left of the city. */
  nox?: NoxMood;
}

const CITY = landingCity().filter((_, i) => i % 2 === 0);

export async function AppHeader({ day = false, eyebrow, title, lede, note, children, nox }: Props) {
  const user = await requireUser();
  const repo = await Q.getActiveRepositoryForUser(db(), user.id);
  const night = await nightShift();
  const bar = (
    <div className="wrap topbar" style={{ position: "relative", zIndex: 2 }}>
      <div className="left">
        <Logo href="/dashboard" day={day} />
        <span className="repo">{repo ? `${repo.owner}/${repo.name}` : "no repository yet"}</span>
      </div>
      <nav aria-label="Dashboard">
        <NavLinks />
        <NightShiftToggle initial={night} />
        <form action={signOutAction} style={{ margin: 0 }}>
          <button type="submit">Sign out</button>
        </form>
      </nav>
    </div>
  );
  if (day) return <header>{bar}</header>;
  return (
    <header className="night night-band">
      {/* The small city needs the title's height; over a bare top bar it would cover the links. */}
      {title ? <City towers={CITY} size={28} plate={520} variant="night" style={{ left: "80%", top: "96%" }} className="band-city" /> : null}
      <svg className="pop" aria-hidden="true" style={{ position: "absolute", right: "9%", top: 110 }} width="46" height="46" viewBox="0 0 40 40">
        <path d="M26 6 A 15 15 0 1 0 34 30 A 12 12 0 1 1 26 6 Z" fill="#E9ECF6" />
      </svg>
      {bar}
      {nox ? <Nox mood={nox} size={150} labelled className="nox-hide-sm" style={{ position: "absolute", right: "30%", bottom: 40, zIndex: 1 }} /> : null}
      {title ? (
        <div className="wrap" style={{ position: "relative", zIndex: 1, paddingTop: 30, paddingBottom: 70 }}>
          {eyebrow ? (
            <div className="mono" style={{ fontSize: 14, color: "#8D97B8", letterSpacing: "0.04em" }}>
              {eyebrow}
            </div>
          ) : null}
          <h1 className="page-title" style={{ marginTop: eyebrow ? 18 : 10, color: "#E9ECF6", maxWidth: "11em" }}>
            {title}
          </h1>
          {lede ? <p className="lede" style={{ maxWidth: 560 }}>{lede}</p> : null}
          {note ? (
            <div className="hand pop" aria-hidden="true" style={{ ["--d" as string]: "500ms", ["--r" as string]: "-3deg", marginTop: 18, fontSize: 27, color: "#FF9A55" }}>
              {note}
            </div>
          ) : null}
          {children ? <div className="row" style={{ marginTop: 30 }}>{children}</div> : null}
        </div>
      ) : null}
    </header>
  );
}
