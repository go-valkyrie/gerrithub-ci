// Starting a Claude Code routine that reviews a patch set.
//
// A routine is a saved Claude Code session configuration on claude.ai that
// can be started over HTTP: POST to its fire URL with its bearer token, and
// it starts a fresh session with the routine's prompt plus the text sent.
// https://platform.claude.com/docs/en/api/claude-code/routines-fire
//
// The Worker fires it for each new patch set from a trusted uploader, after
// Gerrit has confirmed the event, so the routine only ever sees patch sets a
// maintainer uploaded. A recheck of someone else's patch set doesn't fire
// it: the reviewing session can post to Gerrit as the bot account, and a
// stranger's change shouldn't get a session with that power without a
// maintainer asking for exactly that.
//
// The text carries only what Gerrit confirmed: the project, numbers, the
// revision's hash and Gerrit's change kind. Never the commit message or any
// other text an uploader wrote.

import type { Target } from "./gerrit";

/** Where to fire the routine, and with what token. */
export interface Routine {
  /** https://api.anthropic.com/v1/claude_code/routines/<trig_...>/fire */
  url: string;
  /** The routine's API token, sk-ant-oat01-... */
  token: string;
}

/** The API version the fire endpoint is called with. */
export const ANTHROPIC_VERSION = "2023-06-01";

/** Only Anthropic's API may receive the token. */
export function routineFrom(url: string | undefined, token: string | undefined): Routine | undefined {
  if (!url || !token) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "api.anthropic.com") return undefined;
  if (!/^\/v1\/claude_code\/routines\/[A-Za-z0-9_]+\/fire$/.test(parsed.pathname)) return undefined;
  return { url: parsed.toString(), token };
}

/** What the routine is told about the patch set, after its saved prompt. */
export function routineText(target: Target, gerritUrl: string, kind: string | undefined): string {
  const page = `${gerritUrl}/c/${target.project}/+/${target.change}/${target.patchset}`;
  return [
    `Review Gerrit change ${target.change}, patch set ${target.patchset}, of ${target.project}.`,
    `CHANGE=${target.change}`,
    `PATCHSET=${target.patchset}`,
    `REVISION=${target.revision}`,
    `PROJECT=${target.project}`,
    `KIND=${kind ?? "unknown"}`,
    `URL=${page}`,
  ].join("\n");
}

/** A failure the caller may retry: the endpoint said it created no session. */
export class RoutineBusy extends Error {}

/**
 * Fires the routine once. Resolves to the new session's URL. The endpoint
 * has no idempotency key, so only an answer that says no session was made
 * (429, 503) is a RoutineBusy; anything else is thrown as a plain Error and
 * must not be retried, or one patch set could get two reviews.
 */
export async function fireRoutine(routine: Routine, text: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(routine.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${routine.token}`,
      "anthropic-version": ANTHROPIC_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text }),
  });
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as { claude_code_session_url?: unknown };
    return typeof body.claude_code_session_url === "string" ? body.claude_code_session_url : "(no session URL)";
  }
  // The status alone: the Worker never logs a body.
  const message = `the routine's endpoint returned ${res.status}`;
  if (res.status === 429 || res.status === 503) throw new RoutineBusy(message);
  throw new Error(message);
}
