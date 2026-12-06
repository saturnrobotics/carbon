// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork: sign in through the HQ identity provider.
//
// `hq` in AUTH_PROVIDERS is GoTrue's built-in Keycloak provider pointed at HQ's
// Keycloak-compatible OpenID provider (see
// contrib/deploying/gcp-tailscale/hq_sign_in.py). HQ returns to Carbon's
// ordinary /callback, which matches the account by email like every OAuth login.
//
// GoTrue copies HQ's userinfo claims, including `hq_capabilities`, into the
// user's metadata, which users can edit themselves. Never let `hq_capabilities`
// (or any other HQ claim in user metadata) drive authorization in Carbon:
// Carbon's roles, permissions and RLS stay authoritative.
import { Button, toast, useMount } from "@carbon/react";
import type { ReactNode } from "react";
import { useRef } from "react";
import { carbonClient } from "../lib/supabase/client";
import { claimHqAutoStart, hqOAuthRequest } from "./sign-in-options";

export async function signInWithHq(redirectTo?: string) {
  const { error } = await carbonClient.auth.signInWithOAuth(
    hqOAuthRequest(window.location.origin, redirectTo)
  );

  if (error) {
    toast.error(error.message);
  }
}

/** Starts HQ sign-in on mount when `auto` (HQ is the only provider). */
export function useHqAutoStart(auto: boolean, redirectTo?: string) {
  const started = useRef(false);
  useMount(() => {
    if (!auto || started.current) return;
    started.current = true;
    let storage: Storage;
    try {
      storage = window.sessionStorage;
    } catch {
      return;
    }
    if (claimHqAutoStart(storage, Date.now())) {
      void signInWithHq(redirectTo);
    }
  });
}

export function HqSignInButton({
  children,
  isDisabled,
  redirectTo
}: {
  children: ReactNode;
  isDisabled?: boolean;
  redirectTo?: string;
}) {
  return (
    <Button
      type="button"
      size="lg"
      className="w-full"
      onClick={() => signInWithHq(redirectTo)}
      isDisabled={isDisabled}
    >
      {children}
    </Button>
  );
}
