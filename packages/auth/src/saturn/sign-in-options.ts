// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork: what the ERP and MES sign-in pages offer, and which sign-in
// they start without a click. Both login loaders spread the result into their
// data; the pages render the HQ button and hide the email form from it.
import type { AuthProvider } from "../config/env";

export type SaturnSignInOptions = {
  /** Email sign-in is on, so the page shows the email form. */
  hasEmailAuth: boolean;
  /** A `?workforce=google` link starts Google when it is the only method. */
  autoGoogle: boolean;
  hasHqAuth: boolean;
  /**
   * A visit bounced from a protected page (it carries `redirectTo`) starts HQ
   * when HQ is the only method. A plain /login, where signing out lands, shows
   * the button instead, so signing out never signs straight back in.
   */
  autoHq: boolean;
};

export function getSaturnSignInOptions(
  url: URL,
  {
    isEnabled,
    hasSsoAuth
  }: { isEnabled: (provider: AuthProvider) => boolean; hasSsoAuth: boolean }
): SaturnSignInOptions {
  const hasEmailAuth = isEnabled("email");
  const hasGoogleAuth = isEnabled("google");
  const hasHqAuth = isEnabled("hq");
  const noOtherMethod =
    !hasEmailAuth &&
    !isEnabled("azure") &&
    !isEnabled("passkey") &&
    !hasSsoAuth;

  return {
    hasEmailAuth,
    autoGoogle:
      url.searchParams.get("workforce") === "google" &&
      hasGoogleAuth &&
      noOtherMethod,
    hasHqAuth,
    autoHq:
      hasHqAuth &&
      url.searchParams.has("redirectTo") &&
      !hasGoogleAuth &&
      noOtherMethod
  };
}

/** The Supabase provider behind `hq` in AUTH_PROVIDERS. */
export const HQ_OAUTH_PROVIDER = "keycloak";

/** HQ returns to Carbon's own /callback, carrying the page to land on. */
export function hqOAuthRequest(origin: string, redirectTo?: string) {
  return {
    provider: HQ_OAUTH_PROVIDER,
    options: {
      redirectTo: `${origin}/callback${
        redirectTo ? `?redirectTo=${encodeURIComponent(redirectTo)}` : ""
      }`,
      scopes: "profile email"
    }
  } as const;
}

const AUTO_START_KEY = "carbon:hq-sign-in:auto-started";
const AUTO_START_WINDOW_MS = 60_000;

/**
 * Claims this tab's automatic start. A second automatic start within the window
 * means the last attempt came straight back to /login (HQ or Carbon refused
 * it), so the person gets the button and the error instead of a redirect loop.
 * Without session storage nothing starts automatically.
 */
export function claimHqAutoStart(storage: Storage, now: number) {
  try {
    const last = Number(storage.getItem(AUTO_START_KEY));
    if (last > 0 && last <= now && now - last < AUTO_START_WINDOW_MS) {
      return false;
    }
    storage.setItem(AUTO_START_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}
