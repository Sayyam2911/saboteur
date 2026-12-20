/** Auth.js sends a failed sign-in back here with `?error=`; say what happened in one line. */
export function signInProblem(error: string | string[] | undefined): string | null {
  const code = Array.isArray(error) ? error[0] : error;
  if (!code) return null;
  if (code === "AccessDenied") return "Sign-in didn't go through: this Saboteur only lets its owner in.";
  return "Sign-in didn't go through. Please try again.";
}
