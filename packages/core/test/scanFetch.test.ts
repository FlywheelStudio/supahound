import { describe, expect, it } from "vitest";
import { isPublicAddress, scopedGet, type FetchLike } from "../src/scan/fetch.js";
import { scanClientCode } from "../src/scan/secrets.js";

const page = (text: string): FetchLike => async () => ({ status: 200, headers: { get: () => "text/html" }, text: async () => text });

describe("isPublicAddress", () => {
  it.each(["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4001::200e"])("%s is public", (a) => expect(isPublicAddress(a)).toBe(true));
  it.each([
    "0.0.0.0", "10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fc00::1", "fd12::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "ff02::1", "not-an-ip", "",
  ])("%s is not", (a) => expect(isPublicAddress(a)).toBe(false));
});

describe("scopedGet and resolved addresses", () => {
  const get = (addresses: string[]) => scopedGet("https://example.com/", "example.com", { fetchImpl: page("ok"), resolveHost: async () => addresses });
  it("requests a host only when every address is public", async () => {
    expect((await get(["93.184.216.34"])).kind).toBe("ok");
    for (const a of [[], ["10.0.0.1"], ["93.184.216.34", "127.0.0.1"]]) {
      expect(await get(a)).toMatchObject({ kind: "refused", reason: "private-address" });
    }
  });
  it("does not run on plain Node without a resolver", async () => {
    await expect(scopedGet("https://example.com/", "example.com")).rejects.toThrow(/resolveHost/);
  });
});

describe("page scanning time", () => {
  it.each([["unclosed script tags", "<script "], ["unclosed link tags", "<link "], ["key-like prefixes", "-eyJaaaaaaaa.eyJ"], ["quoted slashes", "\"/a"]])(
    "stays bounded on repeated %s", async (_name, piece) => {
      const started = performance.now();
      await scanClientCode("https://example.com/", "example.com", { fetchImpl: page(piece.repeat(Math.ceil(500_000 / piece.length))) });
      expect(performance.now() - started).toBeLessThan(5000);
    });
});
