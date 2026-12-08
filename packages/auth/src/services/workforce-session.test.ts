// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { beforeEach, describe, expect, it, vi } from "vitest";
import "../../../kv/src/redis-test-fixture";
import { recordedLogs, recordLogs } from "../../../logger/src/log-test-fixture";
import { getAuthSessionCookieOptions } from "./session.server";

// The module reads its configuration once, at import.
vi.hoisted(() => {
  vi.stubEnv("DOMAIN", "example.com");
  vi.stubEnv("CARBON_EDITION", "");
  vi.stubEnv("AUTH_COOKIE_SUFFIX", "");
  vi.stubEnv("CONTROLLED_ENVIRONMENT", "");
  vi.stubEnv("ERP_URL", "https://erp.example.com");
  vi.stubEnv("MES_URL", "https://mes.example.com");
});

/** What the session module logged at `level`. */
const logged = (level: "error" | "warning") =>
  recordedLogs().filter(
    (record) => record.level === level && record.category.includes("session")
  );

const configured = {
  erpUrl: "https://erp.example.com",
  mesUrl: "https://mes.example.com"
};

beforeEach(() => {
  recordLogs();
});

describe("workforce session cookies", () => {
  it.each([
    ["https://erp.example.com", "carbon-erp"],
    ["https://mes.example.com", "carbon-mes"]
  ])("uses a secure host-only cookie for %s", (url, name) => {
    expect(
      getAuthSessionCookieOptions(new Request(url), {
        erpUrl: "https://erp.example.com",
        mesUrl: "https://mes.example.com",
        isDevelopment: false
      })
    ).toEqual({
      name,
      httpOnly: true,
      path: "/",
      sameSite: "lax",
      secure: true,
      secrets: expect.any(Array)
    });
  });

  it("allows insecure cookies only for an explicit local development request", () => {
    expect(
      getAuthSessionCookieOptions(new Request("http://localhost:3000"), {
        erpUrl: "http://localhost:3000",
        mesUrl: "http://localhost:3001",
        isDevelopment: true
      }).secure
    ).toBe(false);
    expect(
      getAuthSessionCookieOptions(new Request("http://erp.example.com"), {
        erpUrl: "http://erp.example.com",
        mesUrl: "http://mes.example.com",
        isDevelopment: true
      }).secure
    ).toBe(true);
  });

  it("never configures a parent domain", () => {
    expect(
      getAuthSessionCookieOptions(new Request("https://erp.example.com"), {
        erpUrl: "https://erp.example.com",
        mesUrl: "https://mes.example.com",
        isDevelopment: false
      })
    ).not.toHaveProperty("domain");
  });

  describe("a host matching neither ERP_URL nor MES_URL", () => {
    it("fails closed with a 500 and one log line naming the host outside development", () => {
      let thrown: unknown;
      try {
        getAuthSessionCookieOptions(
          new Request("https://other.example.com/x"),
          { ...configured, isDevelopment: false }
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(500);
      expect(logged("error").map((record) => record.properties)).toEqual([
        { host: "other.example.com" }
      ]);
      expect(logged("warning")).toEqual([]);
    });

    it("never falls back to the shared carbon cookie outside development", () => {
      expect(() =>
        getAuthSessionCookieOptions(
          new Request("https://erp.example.com:8443"),
          {
            ...configured,
            isDevelopment: false
          }
        )
      ).toThrow(Response);
    });

    it("keeps the shared carbon cookie in development and warns once per host", () => {
      const request = () => new Request("http://fallback.localhost:3000/x");

      const first = getAuthSessionCookieOptions(request(), {
        ...configured,
        isDevelopment: true
      });
      const second = getAuthSessionCookieOptions(request(), {
        ...configured,
        isDevelopment: true
      });

      expect(first.name).toBe("carbon");
      expect(second.name).toBe("carbon");
      expect(first).not.toHaveProperty("domain");
      expect(logged("error")).toEqual([]);
      expect(logged("warning").map((record) => record.properties)).toEqual([
        { host: "fallback.localhost:3000" }
      ]);
    });
  });
});
