// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { describe, expect, it } from "vitest";
import type { AuthProvider } from "../config/env";
import {
  claimHqAutoStart,
  getSaturnSignInOptions,
  hqOAuthRequest
} from "./sign-in-options";

const LOGIN = "https://erp.example.com/login";
// An unauthenticated visit to a protected page lands here with redirectTo.
const BOUNCED = `${LOGIN}?redirectTo=%2Fx%2Fparts`;
const WORKFORCE = `${LOGIN}?workforce=google`;

const options = (url: string, providers: AuthProvider[], hasSsoAuth = false) =>
  getSaturnSignInOptions(new URL(url), {
    isEnabled: (provider) => providers.includes(provider),
    hasSsoAuth
  });

const none = {
  hasEmailAuth: false,
  autoGoogle: false,
  hasHqAuth: false,
  autoHq: false
};

describe("Google workforce entry", () => {
  it("starts Google from a workforce link when Google is the only method", () => {
    expect(options(WORKFORCE, ["google"])).toEqual({
      ...none,
      autoGoogle: true
    });
  });

  it("does not start Google without the workforce link", () => {
    expect(options(LOGIN, ["google"])).toEqual(none);
  });

  it("does not start Google beside email, and shows the email form", () => {
    expect(options(WORKFORCE, ["google", "email"])).toEqual({
      ...none,
      hasEmailAuth: true
    });
  });

  it.each<AuthProvider>(["azure", "passkey"])(
    "does not start Google beside %s",
    (other) => {
      expect(options(WORKFORCE, ["google", other])).toEqual(none);
    }
  );

  it("does not start Google beside SSO", () => {
    expect(options(WORKFORCE, ["google"], true)).toEqual(none);
  });
});

describe("HQ sign-in", () => {
  it("starts HQ for a bounced visit when HQ is the only method", () => {
    expect(options(BOUNCED, ["hq"])).toEqual({
      ...none,
      hasHqAuth: true,
      autoHq: true
    });
  });

  // Signing out lands on a plain /login; starting HQ there signs straight back in.
  it.each([LOGIN, WORKFORCE])("shows HQ without starting it on %s", (url) => {
    expect(options(url, ["hq"])).toEqual({ ...none, hasHqAuth: true });
  });

  it("offers HQ beside Google during the transition without starting either", () => {
    expect(options(BOUNCED, ["hq", "google"])).toEqual({
      ...none,
      hasHqAuth: true
    });
  });

  it.each<AuthProvider>(["azure", "passkey"])(
    "does not start HQ beside %s",
    (other) => {
      expect(options(BOUNCED, ["hq", other])).toEqual({
        ...none,
        hasHqAuth: true
      });
    }
  );

  it("does not start HQ beside email", () => {
    expect(options(BOUNCED, ["hq", "email"])).toEqual({
      ...none,
      hasEmailAuth: true,
      hasHqAuth: true
    });
  });

  it("does not start HQ beside SSO", () => {
    expect(options(BOUNCED, ["hq"], true)).toEqual({
      ...none,
      hasHqAuth: true
    });
  });

  it("offers no HQ where it is not configured", () => {
    expect(options(BOUNCED, ["google"])).toEqual(none);
  });
});

describe("the HQ sign-in request", () => {
  // GoTrue's built-in Keycloak provider is pointed at HQ, and HQ returns to
  // Carbon's own /callback like every OAuth sign-in.
  it("returns to the page the visit was bounced from", () => {
    expect(
      hqOAuthRequest("https://erp.example.com", "/x/parts/part.rev?tab=1")
    ).toEqual({
      provider: "keycloak",
      options: {
        redirectTo:
          "https://erp.example.com/callback?redirectTo=%2Fx%2Fparts%2Fpart.rev%3Ftab%3D1",
        scopes: "profile email"
      }
    });
  });

  it("returns to the bare callback without a destination", () => {
    expect(hqOAuthRequest("https://erp.example.com")).toEqual({
      provider: "keycloak",
      options: {
        redirectTo: "https://erp.example.com/callback",
        scopes: "profile email"
      }
    });
  });
});

const AUTO_START_KEY = "carbon:hq-sign-in:auto-started";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    }
  } as unknown as Storage;
  return { storage, values };
}

describe("starting HQ sign-in automatically", () => {
  it("starts once, then shows the button when sign-in bounces straight back", () => {
    const { storage, values } = memoryStorage();
    expect(claimHqAutoStart(storage, 1_000_000)).toBe(true);
    expect(values.get(AUTO_START_KEY)).toBe("1000000");
    expect(claimHqAutoStart(storage, 1_000_000 + 59_999)).toBe(false);
    expect(values.get(AUTO_START_KEY)).toBe("1000000");
  });

  it("starts again once the previous attempt is older than a minute", () => {
    const { storage, values } = memoryStorage({ [AUTO_START_KEY]: "1000000" });
    expect(claimHqAutoStart(storage, 1_000_000 + 60_000)).toBe(true);
    expect(values.get(AUTO_START_KEY)).toBe("1060000");
  });

  it.each(["", "not-a-number", "-5", "9000000"])(
    "ignores the stored value %j",
    (stored) => {
      const { storage } = memoryStorage({ [AUTO_START_KEY]: stored });
      expect(claimHqAutoStart(storage, 1_000_000)).toBe(true);
    }
  );

  it.each([
    { state: "blocked", readable: false },
    { state: "full", readable: true }
  ])("never starts when session storage is $state", ({ readable }) => {
    const storage = {
      getItem: () => {
        if (!readable) throw new Error("SecurityError");
        return null;
      },
      setItem: () => {
        throw new Error(readable ? "QuotaExceededError" : "SecurityError");
      }
    } as unknown as Storage;
    expect(claimHqAutoStart(storage, 1_000_000)).toBe(false);
  });
});
