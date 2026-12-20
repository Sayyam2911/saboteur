import "server-only";
import { cookies } from "next/headers";
import { SHIFT_COOKIE, isNightShift } from "./shift-cookie.ts";

/** Whether the person turned night shift on (read on the server for the first paint). */
export async function nightShift(): Promise<boolean> {
  return isNightShift((await cookies()).get(SHIFT_COOKIE)?.value);
}
