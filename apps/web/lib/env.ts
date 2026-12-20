// Everything secret comes from environment variables (docs/02 "Deployment"); see .env.example.

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (see .env.example)`);
  return value;
}

/** GitHub logins allowed to sign in. Saboteur is a one-person app (docs/01); empty means anyone. */
export function allowedLogins(raw = process.env.SABOTEUR_ALLOWED_LOGINS ?? ""): string[] {
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isAllowedLogin(login: string, raw?: string): boolean {
  const allowed = allowedLogins(raw);
  return allowed.length === 0 || allowed.includes(login.toLowerCase());
}
