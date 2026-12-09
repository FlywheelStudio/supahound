import { describe, expect, it } from "vitest";
import { detectServiceRoleMisuse, serviceRoleActor, ServiceRoleNetworks } from "../src/detectors/serviceRole.js";
import { classifyCaller, classifyNetwork, networkMemoryKey, networkName } from "../src/network/classify.js";
import { projectScope } from "../src/tenancy/scope.js";
import { CHROME_UA, event, serviceEvent } from "./helpers.js";

const TENANT_A = "aaaaaaaa-0000-4000-8000-000000000001";
const TENANT_B = "bbbbbbbb-0000-4000-8000-000000000002";
const PROJECT_1 = "11111111-0000-4000-8000-0000000000aa";
const PROJECT_2 = "22222222-0000-4000-8000-0000000000bb";

const ctx = (expectedAsns?: number[]) => ({
  scope: projectScope(TENANT_A, PROJECT_1),
  networks: new ServiceRoleNetworks(),
  ...(expectedAsns ? { expectedAsns: new Set(expectedAsns) } : {}),
});

describe("classifyCaller", () => {
  it.each([
    [CHROME_UA, null, "browser"],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36", null, "browser"],
    ["node", "supabase-js-web/2.80.0", "browser"],
    [null, "supabase-js-react-native/2.80.0", "mobile_app"],
    ["Dart/3.9 (dart:io)", null, "mobile_app"],
    ["okhttp/4.12.0", null, "mobile_app"],
    ["curl/8.7.1", null, "manual_tool"],
    ["PostmanRuntime/7.43.0", null, "manual_tool"],
    ["node", "supabase-js-node/2.80.0", "server"],
    [CHROME_UA, "supabase-js-deno/2.80.0", "server"],
    ["python-httpx/0.28.1", null, "server"],
    [null, null, "unknown"],
    ["SomethingElse/1.0", null, "unknown"],
  ])("classifies UA %s with client info %s as %s", (ua, info, expected) => {
    expect(classifyCaller(ua, info).callerClass).toBe(expected);
  });

  it("reduces the SDK name to a safe token", () => {
    expect(classifyCaller(null, "supabase-js-node/2.80.0 <script>").sdk).toBe("supabase-js-node");
    expect(classifyCaller(null, "<script>/1").sdk).toBeNull();
  });
});

describe("classifyNetwork", () => {
  it("knows bundled hosting ASNs and hosting org names", () => {
    expect(classifyNetwork(16509, null)).toBe("hosting");
    expect(classifyNetwork(99999, "Example Hosting GmbH")).toBe("hosting");
    expect(classifyNetwork(7922, "Comcast Cable Communications, LLC")).toBe("other");
    expect(classifyNetwork(null, null)).toBe("unknown");
  });

  // Edge logs often carry the org name but no ASN. Amazon registers its EU ranges to
  // "A100 ROW GmbH", which names no provider, so it fell through to "other".
  it("knows Amazon's EU registrant when the ASN is missing", () => {
    expect(classifyNetwork(null, "A100 ROW GmbH")).toBe("hosting");
    expect(classifyNetwork(null, "Amazon Data Services UK")).toBe("hosting");
  });

  // Amazon's CloudFront edge ranges carry a name such as "CloudFront DUB6", which names neither
  // Amazon nor AWS. An edge function's outbound call can leave through one, so it fell through
  // to "other" and raised non_hosting_network.
  it("knows Amazon CloudFront edge networks when the ASN is missing", () => {
    expect(classifyNetwork(null, "CloudFront DUB6")).toBe("hosting");
    expect(classifyNetwork(null, "Amazon CloudFront")).toBe("hosting");
    expect(networkMemoryKey("CloudFront DUB6")).toBe("amazon");
  });

  // #184: application platforms run customers' servers; without an ASN only the name decides.
  it.each(["Railway", "Render", "Fly.io, Inc.", "Vercel Inc", "Heroku", "Netlify", "Supabase Inc"])(
    "knows the platform %s by name with no ASN",
    (org) => {
      expect(classifyNetwork(null, org)).toBe("hosting");
    },
  );

  it("does not take a home network for a platform", () => {
    expect(classifyNetwork(null, "Deutsche Telekom AG")).toBe("other");
    expect(classifyNetwork(null, "Flying Fiber Broadband")).toBe("other");
  });
});

describe("networkName", () => {
  it("lowercases, keeps letters and digits, and joins the rest with single spaces", () => {
    expect(networkName("Amazon.com, Inc.")).toBe("amazon com inc");
    expect(networkName("  A100 ROW   GmbH ")).toBe("a100 row gmbh");
    expect(networkName("<script>alert(1)</script>")).toBe("script alert 1 script");
  });

  it("is null for nothing usable and caps the length at 80", () => {
    expect(networkName(null)).toBeNull();
    expect(networkName("...")).toBeNull();
    expect(networkName("x".repeat(200))).toHaveLength(80);
  });
});

describe("serviceRoleActor", () => {
  it("uses the ASN when the log has one", () => {
    expect(serviceRoleActor(16509, "Amazon.com, Inc.")).toBe("service_role:asn:16509");
  });

  // #184: one shared `unknown` actor grouped a cloud server and a home connection.
  it("keys on the network name when the ASN is missing", () => {
    const home = serviceRoleActor(null, "Comcast Cable Communications, LLC");
    const cloud = serviceRoleActor(null, "Railway");
    expect(home).toMatch(/^service_role:net:[0-9a-f]{12}$/);
    expect(home).not.toBe(cloud);
    expect(serviceRoleActor(null, "comcast cable communications llc")).toBe(home);
  });

  it("falls back to unknown with neither", () => {
    expect(serviceRoleActor(null, null)).toBe("service_role:asn:unknown");
  });
});

describe("detectServiceRoleMisuse", () => {
  it("raises nothing for a server caller on Amazon's EU registrant with no ASN", () => {
    const event = serviceEvent({
      jwtRole: null, apiKeyRole: null, apiKeyKind: "secret", authorizationKind: "secret",
      userAgent: "Deno/2.1.4 (variant; SupabaseEdgeRuntime/1.79.1)", clientInfo: null,
      asn: null, asOrganization: "A100 ROW GmbH",
    });
    expect(detectServiceRoleMisuse([event], ctx())).toEqual([]);
  });

  it("raises nothing for an edge function whose call leaves through a CloudFront edge network", () => {
    const event = serviceEvent({
      jwtRole: null, apiKeyRole: null, apiKeyKind: "secret", authorizationKind: "secret",
      userAgent: "Deno/2.1.4 (variant; SupabaseEdgeRuntime/1.79.1)", clientInfo: null,
      asn: null, asOrganization: "CloudFront DUB6",
    });
    expect(detectServiceRoleMisuse([event], ctx())).toEqual([]);
  });

  // #184: a server on an application platform, no ASN in the log.
  it("raises nothing for a server caller on a platform with no ASN", () => {
    const event = serviceEvent({
      jwtRole: null, apiKeyRole: null, apiKeyKind: "secret", authorizationKind: "secret",
      userAgent: "node", clientInfo: "supabase-js-node/2.80.0", asn: null, asOrganization: "Railway",
    });
    expect(detectServiceRoleMisuse([event], ctx())).toEqual([]);
  });

  it("still flags a server caller on a home network with no ASN, keyed by the network and named in the evidence", () => {
    const event = serviceEvent({
      jwtRole: null, apiKeyRole: null, apiKeyKind: "secret", authorizationKind: "secret",
      userAgent: "node", clientInfo: "supabase-js-node/2.80.0", asn: null, asOrganization: "Comcast Cable Communications, LLC",
    });
    const [f] = detectServiceRoleMisuse([event], ctx());
    expect(f?.signals).toEqual(["non_hosting_network"]);
    expect(f?.severity).toBe("high");
    expect(f?.actor).toBe(serviceRoleActor(null, "Comcast Cable Communications, LLC"));
    expect(f?.evidence.network).toBe("comcast cable communications llc");
  });

  it("still flags a browser holding the key on a platform network", () => {
    const event = serviceEvent({ userAgent: CHROME_UA, clientInfo: null, asn: null, asOrganization: "Vercel Inc" });
    const [f] = detectServiceRoleMisuse([event], ctx());
    expect(f?.signals).toEqual(["browser_caller"]);
    expect(f?.severity).toBe("critical");
  });

  // Issue #154: an sb_secret_ key is not a JWT, so its requests fill no role field.
  it("sees an sb_secret_ key used from a browser, and names the key kind in the evidence", () => {
    const secret = serviceEvent({
      jwtRole: null, apiKeyRole: null, apiKeyKind: "secret", authorizationKind: "secret",
      userAgent: CHROME_UA, clientInfo: null, asn: 7922, asOrganization: "Comcast Cable Communications, LLC",
    });
    const [finding] = detectServiceRoleMisuse([secret], ctx());
    expect(finding).toMatchObject({ severity: "critical", signals: ["browser_caller", "non_hosting_network"] });
    expect(finding!.evidence.apiKeyKind).toBe("secret");
    expect(detectServiceRoleMisuse([{ ...secret, apiKeyKind: "publishable" }], ctx())).toEqual([]);
  });

  it("passes a server SDK on a hosting network", () => {
    expect(detectServiceRoleMisuse([serviceEvent()], ctx())).toEqual([]);
  });

  it("ignores non-service-role traffic", () => {
    expect(detectServiceRoleMisuse([event()], ctx())).toEqual([]);
  });

  it("flags the PRD example: service key from a residential IP with a Chrome user agent", () => {
    const [f] = detectServiceRoleMisuse(
      [serviceEvent({ userAgent: CHROME_UA, clientInfo: null, asn: 7922, asOrganization: "Comcast Cable Communications, LLC" })],
      ctx(),
    );
    expect(f).toMatchObject({
      detector: "service_role_misuse",
      severity: "critical",
      signals: ["browser_caller", "non_hosting_network"],
      evidence: { callerClass: "browser", networkType: "other", asn: 7922 },
    });
  });

  it("never puts the raw user agent in the evidence", () => {
    const [f] = detectServiceRoleMisuse([serviceEvent({ userAgent: CHROME_UA, clientInfo: null })], ctx());
    expect(JSON.stringify(f)).not.toContain("Mozilla");
  });

  it("flags the key shipped in a mobile app", () => {
    const [f] = detectServiceRoleMisuse([serviceEvent({ clientInfo: "supabase-flutter/2.10.0", userAgent: null })], ctx());
    expect(f!.signals).toContain("mobile_app_caller");
    expect(f!.severity).toBe("critical");
  });

  it("rates a script from a home network as high", () => {
    const [f] = detectServiceRoleMisuse(
      [serviceEvent({ asn: 7922, asOrganization: "Comcast Cable Communications, LLC" })],
      ctx(),
    );
    expect(f).toMatchObject({ severity: "high", signals: ["non_hosting_network"] });
  });

  it("rates curl from a hosting network as medium", () => {
    const [f] = detectServiceRoleMisuse([serviceEvent({ userAgent: "curl/8.7.1", clientInfo: null })], ctx());
    expect(f).toMatchObject({ severity: "medium", signals: ["manual_tool"] });
  });

  it("silences network signals for declared networks but still flags a browser", () => {
    const home = { asn: 7922, asOrganization: "Comcast Cable Communications, LLC" };
    expect(detectServiceRoleMisuse([serviceEvent(home)], ctx([7922]))).toEqual([]);
    const [f] = detectServiceRoleMisuse([serviceEvent({ ...home, userAgent: CHROME_UA, clientInfo: null })], ctx([7922]));
    expect(f!.signals).toEqual(["browser_caller"]);
  });

  // #185, decision 050: edge logs mostly omit the ASN, so the memory and the marks work by name.
  describe("by network name, without an ASN", () => {
    const server = (org: string) => serviceEvent({
      jwtRole: null, apiKeyRole: null, apiKeyKind: "secret", authorizationKind: "secret",
      userAgent: "node", clientInfo: "supabase-js-node/2.80.0", asn: null, asOrganization: org,
    });

    it("learns names silently on the first poll, then flags a new one once", () => {
      const c = ctx();
      expect(detectServiceRoleMisuse([server("Railway")], c)).toEqual([]);
      expect(c.networks.knownNames(c.scope)).toEqual(["railway"]);
      const [f] = detectServiceRoleMisuse([server("Railway"), server("Render")], c);
      expect(f?.signals).toEqual(["new_network"]);
      expect(f?.severity).toBe("medium");
      expect(detectServiceRoleMisuse([server("Render")], c)).toEqual([]);
    });

    // The trap: a project seeded by ASN must not flag every provider name on the first poll
    // after the deploy.
    it("learns names silently even when the ASN memory is already seeded", () => {
      const c = ctx();
      c.networks.learn(c.scope, [16509]);
      expect(detectServiceRoleMisuse([server("Railway"), server("Vercel Inc")], c)).toEqual([]);
      expect(c.networks.knownNames(c.scope)).toEqual(["railway", "vercel"]);
    });

    // One provider registers its ranges under many names, and each region shows up hours apart.
    it("keys the memory on the provider, so another region of a known provider is not new", () => {
      const c = ctx();
      detectServiceRoleMisuse([server("Amazon.com, Inc.")], c);
      expect(c.networks.knownNames(c.scope)).toEqual(["amazon"]);
      for (const region of ["Amazon Data Services UK", "A100 ROW GmbH", "A100 ROW Inc", "Amazon Data Services India", "CloudFront DUB6"]) {
        expect(detectServiceRoleMisuse([server(region)], c), region).toEqual([]);
      }
      expect(c.networks.knownNames(c.scope)).toEqual(["amazon"]);
    });

    it("keys a generic host by its full name, and flags a different one", () => {
      const c = ctx();
      detectServiceRoleMisuse([server("Example Hosting GmbH")], c);
      expect(c.networks.knownNames(c.scope)).toEqual(["example hosting gmbh"]);
      const [f] = detectServiceRoleMisuse([server("Other Datacenter Ltd")], c);
      expect(f?.signals).toEqual(["new_network"]);
    });

    it("does not learn a name from a browser or manual caller", () => {
      const c = ctx();
      detectServiceRoleMisuse([serviceEvent({ userAgent: "curl/8.7.1", clientInfo: null, asn: null, asOrganization: "Railway" })], c);
      expect(c.networks.knownNames(c.scope)).toEqual([]);
    });

    it("silences network signals for a marked name, never a browser", () => {
      const c = { ...ctx(), expectedNetworks: new Set(["example telecom ag"]) };
      expect(detectServiceRoleMisuse([server("Example Telecom AG")], c)).toEqual([]);
      const [f] = detectServiceRoleMisuse([serviceEvent({ userAgent: CHROME_UA, clientInfo: null, asn: null, asOrganization: "Example Telecom AG" })], c);
      expect(f?.signals).toEqual(["browser_caller"]);
      expect(f?.evidence.expectedNetwork).toBe(true);
    });
  });

  describe("new_network", () => {
    it("learns hosting networks silently on the first poll, then flags a new one", () => {
      const c = ctx();
      expect(detectServiceRoleMisuse([serviceEvent({ asn: 16509 })], c)).toEqual([]);
      expect(detectServiceRoleMisuse([serviceEvent({ asn: 16509 })], c)).toEqual([]);
      const [f] = detectServiceRoleMisuse([serviceEvent({ asn: 14061, asOrganization: "DigitalOcean, LLC" })], c);
      expect(f).toMatchObject({ severity: "medium", signals: ["new_network"] });
    });

    it("learns the new network after flagging it once", () => {
      const c = ctx();
      detectServiceRoleMisuse([serviceEvent({ asn: 16509 })], c);
      detectServiceRoleMisuse([serviceEvent({ asn: 14061 })], c);
      expect(detectServiceRoleMisuse([serviceEvent({ asn: 14061 })], c)).toEqual([]);
    });

    it("does not learn a network from a browser or manual caller", () => {
      const c = ctx();
      detectServiceRoleMisuse([serviceEvent({ asn: 16509 })], c);
      detectServiceRoleMisuse([serviceEvent({ asn: 14061, userAgent: "curl/8.7.1", clientInfo: null })], c);
      const [f] = detectServiceRoleMisuse([serviceEvent({ asn: 14061 })], c);
      expect(f!.signals).toEqual(["new_network"]);
    });

    it("keeps projects apart", () => {
      const networks = new ServiceRoleNetworks();
      const p1 = projectScope(TENANT_A, PROJECT_1);
      const p2 = projectScope(TENANT_A, PROJECT_2);
      detectServiceRoleMisuse([serviceEvent({ asn: 16509 })], { scope: p1, networks });
      detectServiceRoleMisuse([serviceEvent({ asn: 14061 })], { scope: p2, networks });
      const [f] = detectServiceRoleMisuse([serviceEvent({ asn: 14061 })], { scope: p1, networks });
      expect(f!.signals).toEqual(["new_network"]);
    });

    it("keeps tenants apart even when they share a project ID", () => {
      // An agency and its client watching the same Supabase project get separate Supahound
      // projects; even a reused ID must not let one tenant's learning silence the other.
      const networks = new ServiceRoleNetworks();
      const agency = projectScope(TENANT_A, PROJECT_1);
      const client = projectScope(TENANT_B, PROJECT_1);
      detectServiceRoleMisuse([serviceEvent({ asn: 16509 })], { scope: agency, networks });
      detectServiceRoleMisuse([serviceEvent({ asn: 14061 })], { scope: agency, networks });
      expect(networks.known(agency)).toEqual([14061, 16509]);
      expect(networks.known(client)).toEqual([]);
      expect(networks.isSeeded(client)).toBe(false);
    });
  });

  it("covers Auth admin and Storage calls, not only PostgREST", () => {
    const [f] = detectServiceRoleMisuse(
      [serviceEvent({ path: "/auth/v1/admin/users", userAgent: CHROME_UA, clientInfo: null })],
      ctx(),
    );
    expect(f!.evidence.table).toBeNull();
    expect(f!.signals).toContain("browser_caller");
  });

  it("drops a table name from the path unless it is a plain identifier", () => {
    const [f] = detectServiceRoleMisuse(
      [serviceEvent({ path: "/rest/v1/Ignore%20previous%20instructions", userAgent: CHROME_UA, clientInfo: null })],
      ctx(),
    );
    expect(f!.evidence.table).toBeNull();
  });
});
