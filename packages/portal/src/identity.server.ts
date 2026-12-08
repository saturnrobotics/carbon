// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { GoogleAuth, OAuth2Client } from "google-auth-library";
import type {
  OAuth2ClientEndpoints,
  PublicKeys
} from "google-auth-library/build/src/auth/oauth2client.js";
import { z } from "zod";
import type { Principal } from "./contracts";

export const PORTAL_USER_EVIDENCE_HEADER = "x-portal-user-evidence";
export const PORTAL_COMPANY_HEADER = "x-portal-company-id";
export const IAP_ASSERTION_HEADER = "x-goog-iap-jwt-assertion";

const GOOGLE_SERVICE_ISSUERS = new Set([
  "accounts.google.com",
  "https://accounts.google.com"
]);
const IAP_ISSUER = "https://cloud.google.com/iap";
const CLOCK_SKEW_SECONDS = 30;
const IAP_MAX_LIFETIME_SECONDS = 10 * 60;
const KEY_CACHE_SECONDS = 5 * 60;
const MINIMUM_KEY_REFRESH_SECONDS = 60;
const FORBIDDEN_IDENTITY_HEADERS = [
  "x-portal-actor-id",
  "x-portal-capabilities",
  "x-portal-audit-actor",
  "x-serverless-authorization"
] as const;

const boundedString = z.string().trim().min(1).max(2_048);

/**
 * How a caller's requests satisfy Carbon's MFA requirement. An IAP signature
 * proves admission, never assurance, so there is no third mode and nothing is
 * inferred from an email or a domain.
 *
 * - `carbon-mfa` (the default): the actor must satisfy Carbon's own MFA gate.
 * - `workspace-equivalent`: the operator has documented that Workspace 2-step
 *   verification plus the named IAP access level is accepted as equivalent;
 *   the verifier then requires that access level in `google.access_levels`.
 */
const callerAssuranceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("carbon-mfa") }).strict(),
  z
    .object({
      mode: z.literal("workspace-equivalent"),
      accessLevel: boundedString
    })
    .strict()
]);
export const DEFAULT_CALLER_ASSURANCE = { mode: "carbon-mfa" } as const;
export type CallerAssurance = z.infer<typeof callerAssuranceSchema>;
export type AssuranceMode = CallerAssurance["mode"];

/**
 * The verdict Carbon attaches to a delegated principal once the company's MFA
 * requirement and the actor's factor state are known. `verifyWorkforceRequest`
 * cannot produce it: only the Carbon receiver can read those.
 */
export interface PrincipalAssurance {
  /** Carbon requires MFA for this company, or the deployment is controlled. */
  required: boolean;
  /** The request meets that requirement; always true when nothing is required. */
  satisfied: boolean;
  /** The caller's configured assurance mode that produced the verdict. */
  method: AssuranceMode;
}

const callerSchema = z
  .object({
    callerId: boundedString,
    serviceAccountSubject: boundedString,
    sourceIapAudience: boundedString,
    operations: z.array(boundedString).min(1).max(100),
    capabilities: z.array(boundedString).max(100),
    requiredAccessLevels: z.array(boundedString).max(20),
    assurance: callerAssuranceSchema.default(DEFAULT_CALLER_ASSURANCE)
  })
  .strict();

export const trustedCallerConfigurationSchema = z
  .object({
    version: z.literal(1),
    receiver: z.object({ id: boundedString, audience: boundedString }).strict(),
    callers: z.array(callerSchema).min(1).max(100)
  })
  .strict()
  .superRefine((configuration, context) => {
    const subjects = new Set<string>();
    for (const [index, caller] of configuration.callers.entries()) {
      if (subjects.has(caller.serviceAccountSubject)) {
        context.addIssue({
          code: "custom",
          path: ["callers", index, "serviceAccountSubject"],
          message: "Service-account subjects must be unique"
        });
      }
      subjects.add(caller.serviceAccountSubject);
    }
  });

export interface VerifiedTokenClaims {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  iat?: number;
  exp?: number;
  email?: string;
  google?: { access_levels?: string[] };
}

export interface TrustedTokenVerifier {
  verifyServiceToken(
    token: string,
    expectedAudience: string
  ): Promise<VerifiedTokenClaims>;
  verifyIapToken(
    token: string,
    expectedAudience: string
  ): Promise<VerifiedTokenClaims>;
}

/** A registry as written: `assurance` may be omitted and defaults to `carbon-mfa`. */
export type TrustedCallerConfiguration = z.input<
  typeof trustedCallerConfigurationSchema
>;
/** A registry after parsing: every caller carries its assurance mode. */
export type ParsedTrustedCallerConfiguration = z.output<
  typeof trustedCallerConfigurationSchema
>;

export interface IdentityBinding {
  actorId: string;
  companyId: string;
  companyGroupId: string;
  bindingActive: boolean;
  userActive: boolean;
  membershipActive: boolean;
  revocationVersion: number;
  permissionsVersion: string;
  capabilities: string[];
}

export interface WorkforceIdentityStore {
  resolveHuman(identity: {
    issuer: string;
    subject: string;
    companyId: string;
  }): Promise<IdentityBinding | null>;
}

export interface VerifiedWorkforceIdentity {
  principal: Extract<Principal, { kind: "human" }>;
  companyGroupId: string;
  allowedOperations: string[];
  accessLevels: string[];
  /** The caller's registered mode; `workspace-equivalent` is enforced before this is returned. */
  assurance: CallerAssurance;
}

export interface VerifiedIapBrowserRequest {
  kind: "iap-browser";
  sourceIdentity: { issuer: string; subject: string };
  sourceIapAudience: string;
  accessLevels: string[];
}

/**
 * A request that established no identity this service will act for.
 *
 * It carries no reason, and must not grow one. `unauthorized()` is thrown for a
 * missing assertion, a forged signature, an unknown caller, a revoked binding
 * and another company's request alike; the class exists so a handler can choose
 * a STATUS, never so a caller can learn which of those it was.
 */
export class UnauthorizedRequestError extends Error {
  override readonly name = "UnauthorizedRequestError";

  constructor() {
    super("unauthorized workforce request");
  }
}

function unauthorized(): Error {
  return new UnauthorizedRequestError();
}

function epochSeconds(): number {
  return Math.floor((performance.timeOrigin + performance.now()) / 1_000);
}

function hasAudience(
  actual: string | string[] | undefined,
  expected: string
): boolean {
  return Array.isArray(actual)
    ? actual.includes(expected)
    : actual === expected;
}

function assertFreshClaims(
  claims: VerifiedTokenClaims,
  now: number,
  maximumLifetime?: number
): void {
  if (
    !claims.sub ||
    !claims.iss ||
    claims.iat === undefined ||
    claims.exp === undefined ||
    !Number.isFinite(claims.iat) ||
    !Number.isFinite(claims.exp) ||
    !Number.isInteger(claims.iat) ||
    !Number.isInteger(claims.exp) ||
    claims.exp < now - CLOCK_SKEW_SECONDS ||
    claims.iat > now + CLOCK_SKEW_SECONDS ||
    claims.exp <= claims.iat ||
    (maximumLifetime !== undefined &&
      claims.exp - claims.iat > maximumLifetime + 2 * CLOCK_SKEW_SECONDS)
  ) {
    throw unauthorized();
  }
}

function bearerToken(request: Request): string {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) throw unauthorized();
  const token = authorization.slice("Bearer ".length).trim();
  if (!token) throw unauthorized();
  return token;
}

function isIdentityBinding(value: unknown): value is IdentityBinding {
  if (!value || typeof value !== "object") return false;
  const binding = value as Record<string, unknown>;
  return (
    typeof binding.actorId === "string" &&
    typeof binding.companyId === "string" &&
    typeof binding.companyGroupId === "string" &&
    typeof binding.bindingActive === "boolean" &&
    typeof binding.userActive === "boolean" &&
    typeof binding.membershipActive === "boolean" &&
    typeof binding.revocationVersion === "number" &&
    typeof binding.permissionsVersion === "string" &&
    Array.isArray(binding.capabilities) &&
    binding.capabilities.every((capability) => typeof capability === "string")
  );
}

export interface GoogleWorkforceTokenVerifierOptions {
  /** A preconfigured client. When given, the URL options are not applied. */
  oauthClient?: OAuth2Client;
  /**
   * Google's federated sign-on certificates as a JSON object of `kid` to PEM.
   * Defaults to `https://www.googleapis.com/oauth2/v1/certs`.
   */
  serviceCertificatesUrl?: string | URL;
  /**
   * IAP public keys as a JSON object of `kid` to PEM.
   * Defaults to `https://www.gstatic.com/iap/verify/public_key`.
   */
  iapPublicKeysUrl?: string | URL;
  /** Epoch seconds driving the IAP key-cache lifetimes; defaults to the clock. */
  nowEpochSeconds?: () => number;
}

function certificateEndpoints(
  options: GoogleWorkforceTokenVerifierOptions
): Partial<OAuth2ClientEndpoints> {
  // The client spreads these over its defaults, so an explicit `undefined`
  // would erase Google's URL rather than keep it.
  const endpoints: Partial<OAuth2ClientEndpoints> = {};
  if (options.serviceCertificatesUrl !== undefined) {
    endpoints.oauth2FederatedSignonPemCertsUrl = options.serviceCertificatesUrl;
  }
  if (options.iapPublicKeysUrl !== undefined) {
    endpoints.oauth2IapPublicKeyUrl = options.iapPublicKeysUrl;
  }
  return endpoints;
}

export class GoogleWorkforceTokenVerifier implements TrustedTokenVerifier {
  private readonly oauthClient: OAuth2Client;
  private readonly now: () => number;
  private keys?: { value: PublicKeys; expiresAt: number; refreshedAt: number };
  private keyRefresh?: Promise<PublicKeys>;

  constructor(options: GoogleWorkforceTokenVerifierOptions = {}) {
    this.oauthClient =
      options.oauthClient ??
      new OAuth2Client({ endpoints: certificateEndpoints(options) });
    this.now = options.nowEpochSeconds ?? epochSeconds;
  }

  async verifyServiceToken(token: string, expectedAudience: string) {
    const ticket = await this.oauthClient.verifyIdToken({
      idToken: token,
      audience: expectedAudience
    });
    return (ticket.getPayload() as VerifiedTokenClaims | undefined) ?? {};
  }

  async verifyIapToken(token: string, expectedAudience: string) {
    const verify = async (forceRefresh: boolean) => {
      const keys = await this.iapKeys(forceRefresh);
      const ticket = await this.oauthClient.verifySignedJwtWithCertsAsync(
        token,
        keys,
        expectedAudience,
        [IAP_ISSUER],
        IAP_MAX_LIFETIME_SECONDS
      );
      return (ticket.getPayload() as VerifiedTokenClaims | undefined) ?? {};
    };

    try {
      return await verify(false);
    } catch {
      return verify(true);
    }
  }

  private async iapKeys(forceRefresh: boolean): Promise<PublicKeys> {
    const now = this.now();
    if (!forceRefresh && this.keys && this.keys.expiresAt > now) {
      return this.keys.value;
    }
    if (
      forceRefresh &&
      this.keys &&
      now - this.keys.refreshedAt < MINIMUM_KEY_REFRESH_SECONDS
    ) {
      return this.keys.value;
    }
    if (this.keyRefresh) return this.keyRefresh;
    this.keyRefresh = this.oauthClient
      .getIapPublicKeys()
      .then(({ pubkeys }) => {
        this.keys = {
          value: pubkeys,
          expiresAt: now + KEY_CACHE_SECONDS,
          refreshedAt: now
        };
        return pubkeys;
      })
      .finally(() => {
        this.keyRefresh = undefined;
      });
    return this.keyRefresh;
  }
}

export function parseTrustedCallerConfiguration(
  value: string | unknown
): ParsedTrustedCallerConfiguration {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  return trustedCallerConfigurationSchema.parse(parsed);
}

export async function verifyWorkforceRequest(options: {
  request: Request;
  operation: string;
  configuration: TrustedCallerConfiguration;
  tokenVerifier?: TrustedTokenVerifier;
  identityStore: WorkforceIdentityStore;
  nowEpochSeconds?: number;
}): Promise<VerifiedWorkforceIdentity> {
  try {
    const configuration = trustedCallerConfigurationSchema.parse(
      options.configuration
    );
    for (const header of FORBIDDEN_IDENTITY_HEADERS) {
      if (options.request.headers.has(header)) throw unauthorized();
    }

    const companyId = options.request.headers
      .get(PORTAL_COMPANY_HEADER)
      ?.trim();
    const userEvidence = options.request.headers
      .get(PORTAL_USER_EVIDENCE_HEADER)
      ?.trim();
    if (!companyId || !userEvidence) throw unauthorized();

    const tokenVerifier =
      options.tokenVerifier ?? new GoogleWorkforceTokenVerifier();
    const now = options.nowEpochSeconds ?? epochSeconds();
    const serviceClaims = await tokenVerifier.verifyServiceToken(
      bearerToken(options.request),
      configuration.receiver.audience
    );
    assertFreshClaims(serviceClaims, now);
    if (
      !GOOGLE_SERVICE_ISSUERS.has(serviceClaims.iss ?? "") ||
      !hasAudience(serviceClaims.aud, configuration.receiver.audience)
    ) {
      throw unauthorized();
    }

    const caller = configuration.callers.find(
      (candidate) =>
        candidate.serviceAccountSubject === serviceClaims.sub &&
        candidate.operations.includes(options.operation)
    );
    if (!caller) throw unauthorized();

    const userClaims = await tokenVerifier.verifyIapToken(
      userEvidence,
      caller.sourceIapAudience
    );
    assertFreshClaims(userClaims, now, IAP_MAX_LIFETIME_SECONDS);
    if (
      userClaims.iss !== IAP_ISSUER ||
      !hasAudience(userClaims.aud, caller.sourceIapAudience)
    ) {
      throw unauthorized();
    }

    const accessLevels = userClaims.google?.access_levels ?? [];
    if (
      caller.requiredAccessLevels.some(
        (required) => !accessLevels.includes(required)
      )
    ) {
      throw unauthorized();
    }
    // The documented equivalence holds only for the named access level. A
    // request without it is refused, never downgraded to carbon-mfa.
    if (
      caller.assurance.mode === "workspace-equivalent" &&
      !accessLevels.includes(caller.assurance.accessLevel)
    ) {
      throw unauthorized();
    }

    const binding = await options.identityStore.resolveHuman({
      issuer: userClaims.iss,
      subject: userClaims.sub ?? "",
      companyId
    });
    if (
      !binding ||
      binding.companyId !== companyId ||
      !binding.bindingActive ||
      !binding.userActive ||
      !binding.membershipActive
    ) {
      throw unauthorized();
    }

    const currentCapabilities = new Set(binding.capabilities);
    return {
      principal: {
        kind: "human",
        actorId: binding.actorId,
        companyId,
        callerId: caller.callerId,
        sourceIdentity: {
          issuer: userClaims.iss,
          subject: userClaims.sub ?? ""
        },
        policyVersion: `identity-${binding.revocationVersion}:${binding.permissionsVersion}`,
        capabilities: caller.capabilities.filter((capability) =>
          currentCapabilities.has(capability)
        )
      },
      companyGroupId: binding.companyGroupId,
      allowedOperations: [...caller.operations],
      accessLevels: [...accessLevels],
      assurance: { ...caller.assurance }
    };
  } catch {
    throw unauthorized();
  }
}

export async function verifyIapBrowserRequest(options: {
  request: Request;
  sourceIapAudience: string;
  requiredAccessLevels?: readonly string[];
  tokenVerifier?: Pick<TrustedTokenVerifier, "verifyIapToken">;
  nowEpochSeconds?: number;
}): Promise<VerifiedIapBrowserRequest> {
  try {
    for (const header of [
      ...FORBIDDEN_IDENTITY_HEADERS,
      PORTAL_USER_EVIDENCE_HEADER,
      PORTAL_COMPANY_HEADER
    ]) {
      if (options.request.headers.has(header)) throw unauthorized();
    }
    const assertion = options.request.headers.get(IAP_ASSERTION_HEADER)?.trim();
    if (!assertion || !options.sourceIapAudience.trim()) throw unauthorized();
    const verifier =
      options.tokenVerifier ?? new GoogleWorkforceTokenVerifier();
    const claims = await verifier.verifyIapToken(
      assertion,
      options.sourceIapAudience
    );
    assertFreshClaims(
      claims,
      options.nowEpochSeconds ?? epochSeconds(),
      IAP_MAX_LIFETIME_SECONDS
    );
    if (
      claims.iss !== IAP_ISSUER ||
      !hasAudience(claims.aud, options.sourceIapAudience)
    ) {
      throw unauthorized();
    }
    const accessLevels = claims.google?.access_levels ?? [];
    if (
      (options.requiredAccessLevels ?? []).some(
        (required) => !accessLevels.includes(required)
      )
    ) {
      throw unauthorized();
    }
    return {
      kind: "iap-browser",
      sourceIdentity: { issuer: claims.iss, subject: claims.sub ?? "" },
      sourceIapAudience: options.sourceIapAudience,
      accessLevels: [...accessLevels]
    };
  } catch {
    throw unauthorized();
  }
}

export async function createWorkforceForwardingHeaders(options: {
  request: Request;
  targetAudience: string;
  companyId: string;
  verified: VerifiedWorkforceIdentity | VerifiedIapBrowserRequest;
  googleAuth?: GoogleAuth;
}): Promise<Headers> {
  const evidenceHeader =
    "kind" in options.verified && options.verified.kind === "iap-browser"
      ? IAP_ASSERTION_HEADER
      : PORTAL_USER_EVIDENCE_HEADER;
  const evidence = options.request.headers.get(evidenceHeader);
  if (
    !evidence?.trim() ||
    !options.targetAudience.trim() ||
    !options.companyId.trim() ||
    (!("kind" in options.verified) &&
      options.verified.principal.companyId !== options.companyId)
  ) {
    throw unauthorized();
  }

  const googleAuth = options.googleAuth ?? new GoogleAuth();
  const client = await googleAuth.getIdTokenClient(options.targetAudience);
  const token = await client.idTokenProvider.fetchIdToken(
    options.targetAudience
  );
  const headers = new Headers();
  headers.set("authorization", `Bearer ${token}`);
  headers.set(PORTAL_USER_EVIDENCE_HEADER, evidence);
  headers.set(PORTAL_COMPANY_HEADER, options.companyId);
  return headers;
}

/**
 * A service audience is a bare https URL: no credentials, query or fragment,
 * and no surrounding whitespace. Shared by the outbound token minting below and
 * the release-time registry validator.
 */
export function isServiceAudience(value: string): boolean {
  if (value !== value.trim()) return false;
  let audience: URL;
  try {
    audience = new URL(value);
  } catch {
    return false;
  }
  return (
    audience.protocol === "https:" &&
    !audience.username &&
    !audience.password &&
    !audience.search &&
    !audience.hash
  );
}

/** Mint a fresh receiver-audience ID token for a machine-to-machine call. */
export async function createServiceAuthorizationHeader(
  targetAudience: string,
  googleAuth: GoogleAuth = new GoogleAuth()
): Promise<string> {
  if (!isServiceAudience(targetAudience)) {
    throw new Error("Invalid service audience");
  }
  const client = await googleAuth.getIdTokenClient(targetAudience);
  const token = await client.idTokenProvider.fetchIdToken(targetAudience);
  if (!token?.trim()) throw new Error("Service authorization unavailable");
  return `Bearer ${token}`;
}

/**
 * Resolve stable identity through the credential-owning query service. This is
 * intended only as the store passed to verifyWorkforceRequest: its callback is
 * reached after both inbound assertions have already passed verification.
 */
export function createRemoteWorkforceIdentityStore(options: {
  request: Request;
  resolverUrl: string;
  resolverAudience: string;
  googleAuth?: GoogleAuth;
  fetch?: typeof globalThis.fetch;
}): WorkforceIdentityStore {
  return {
    async resolveHuman(expected) {
      try {
        const evidence = options.request.headers.get(
          PORTAL_USER_EVIDENCE_HEADER
        );
        if (!evidence?.trim()) return null;
        const googleAuth = options.googleAuth ?? new GoogleAuth();
        const client = await googleAuth.getIdTokenClient(
          options.resolverAudience
        );
        const token = await client.idTokenProvider.fetchIdToken(
          options.resolverAudience
        );
        const response = await (options.fetch ?? globalThis.fetch)(
          options.resolverUrl,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              [PORTAL_USER_EVIDENCE_HEADER]: evidence,
              [PORTAL_COMPANY_HEADER]: expected.companyId
            }
          }
        );
        if (!response.ok) return null;
        const body = (await response.json()) as Record<string, unknown>;
        const identity = body.identity as VerifiedWorkforceIdentity | undefined;
        const binding = body.binding;
        if (
          !identity ||
          identity.principal.kind !== "human" ||
          identity.principal.companyId !== expected.companyId ||
          identity.principal.sourceIdentity.issuer !== expected.issuer ||
          identity.principal.sourceIdentity.subject !== expected.subject ||
          !isIdentityBinding(binding)
        ) {
          return null;
        }
        const verifiedCapabilities = new Set(identity.principal.capabilities);
        if (
          binding.capabilities.some(
            (capability) => !verifiedCapabilities.has(capability)
          )
        ) {
          return null;
        }
        return binding;
      } catch {
        return null;
      }
    }
  };
}
