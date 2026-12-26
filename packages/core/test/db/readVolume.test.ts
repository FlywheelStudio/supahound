import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadReadHistory, saveReadVolume } from "../../src/db/readVolume.js";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { withTenantForUser } from "../../src/db/user.js";
import { hourKey, readersOf, type Reader } from "../../src/detectors/readVolume.js";
import { tenantId, verifiedUserId, type ProjectId, type TenantId } from "../../src/tenancy/scope.js";
import { ALICE, BOB, event, serviceEvent } from "../helpers.js";
import { pgInfo, useDb } from "./harness.js";

// Detector 14's memory (decision 064): hourly totals, the normal level, learning, retention, RLS.

const NOW = new Date("2026-12-20T12:30:00Z");
const daysAgo = (n: number, hour = 3) => new Date(Date.UTC(2026, 11, 20 - n, hour));

describe.skipIf(pgInfo === null)("read volume memory", () => {
  const db = useDb();

  async function project(): Promise<{ t: TenantId; p: ProjectId }> {
    const t = tenantId(randomUUID());
    return withTenant(db.app, t, async (tx) => {
      await repo.createTenant(tx, "Volume");
      const conn = await repo.createConnection(tx, db.vault, { label: "org", token: "token" });
      return { t, p: await repo.createProject(tx, { connectionId: conn, supabaseRef: "abcdefghijklmnopqrst", name: "Volume app" }) };
    });
  }
  const at = (when: Date) => ({ firstSeen: when.toISOString(), lastSeen: when.toISOString() });
  const service = (rows: number, when: Date): Reader[] => readersOf([serviceEvent({ contentRange: "0-999/*", hits: rows / 1000, ...at(when) })]);
  const user = (rows: number, when: Date, sub = ALICE): Reader[] => readersOf([event({ contentRange: "0-999/*", hits: rows / 1000, jwtSubject: sub, ...at(when) })]);
  const save = (s: { t: TenantId; p: ProjectId }, readers: Reader[], now = NOW) => withTenant(db.app, s.t, (tx) => saveReadVolume(tx, s.p, readers, now));
  const load = (s: { t: TenantId; p: ProjectId }, readers: Reader[], now = NOW) => withTenant(db.app, s.t, (tx) => loadReadHistory(tx, s.p, readers, now));

  it("adds polls of one hour together and stores no user ID", async () => {
    const s = await project();
    await save(s, user(5000, NOW));
    await save(s, user(7000, NOW));
    const [r] = user(1000, NOW);
    expect((await load(s, [r!])).hours.get(hourKey(r!.key, Date.UTC(2026, 11, 20, 12)))).toBe(12_000);
    const stored = await db.admin.query("SELECT v::text AS row FROM supahound.read_volume_hours v WHERE tenant_id = $1", [s.t]);
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].row).not.toContain(ALICE);
  });

  it("is learned 3 days after the first poll, quiet or not", async () => {
    const s = await project();
    const first = daysAgo(3, 12);
    await save(s, [], first);
    await save(s, [], NOW); // A later poll does not restart it.
    expect((await load(s, [], new Date(first.getTime() + 3 * 86_400_000 - 1000))).learned).toBe(false);
    expect((await load(s, [], new Date(first.getTime() + 3 * 86_400_000))).learned).toBe(true);
  });

  it("does not let two large days become normal, but a third does", async () => {
    const s = await project();
    const [r] = service(1000, NOW);
    for (const d of [1, 2]) await save(s, service(900_000, daysAgo(d)));
    expect((await load(s, [r!])).typical.get(r!.key)).toBeUndefined();
    await save(s, service(800_000, daysAgo(4)));
    expect((await load(s, [r!])).typical.get(r!.key)).toBe(800_000);
  });

  it("never counts today as normal", async () => {
    const s = await project();
    const [r] = service(1000, NOW);
    for (const d of [1, 2]) await save(s, service(900_000, daysAgo(d)));
    await save(s, service(900_000, NOW));
    expect((await load(s, [r!])).typical.get(r!.key)).toBeUndefined();
  });

  it("shares one normal level between signed-in users, and keeps it apart from service keys", async () => {
    const s = await project();
    for (const d of [1, 2, 3]) {
      await save(s, user(20_000 + d * 1000, daysAgo(d), BOB));
      await save(s, service(900_000, daysAgo(d)));
    }
    const { typical } = await load(s, user(1000, NOW));
    expect([...typical]).toEqual([["signed_in", 21_000]]);
  });

  it("deletes hours past the history window, on a poll with no reader too", async () => {
    const s = await project();
    await save(s, service(5000, daysAgo(40)), daysAgo(40));
    await save(s, service(5000, NOW));
    await save(s, []);
    const left = await db.admin.query("SELECT hour FROM supahound.read_volume_hours WHERE tenant_id = $1", [s.t]);
    expect(left.rows.map((r) => r.hour.toISOString())).toEqual(["2026-12-20T12:00:00.000Z"]);
    await save(s, [], new Date(NOW.getTime() + 40 * 86_400_000));
    expect((await db.admin.query("SELECT 1 FROM supahound.read_volume_hours WHERE tenant_id = $1", [s.t])).rows).toEqual([]);
  });

  it("keeps two tenants apart, and lets no signed-in user write", async () => {
    const [a, b] = [await project(), await project()];
    await save(a, service(5000, NOW));
    expect((await load(b, service(1000, NOW))).hours.size).toBe(0);
    const owner = verifiedUserId(randomUUID());
    await withTenant(db.app, a.t, (tx) => tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')", [a.t, owner]));
    await expect(withTenantForUser(db.app, owner, a.t, (tx) => tx.query(
      `INSERT INTO supahound.read_volume_hours (tenant_id, project_id, kind, caller, hour, rows_read)
       VALUES ($1, $2, 'service_role', 'abcdef012345', $3, 1)`, [a.t, a.p, NOW]))).rejects.toThrow(/row-level security/);
    const changed = await withTenantForUser(db.app, owner, a.t, (tx) => tx.query(
      "UPDATE supahound.read_volume_hours SET rows_read = 0 WHERE tenant_id = $1 RETURNING caller", [a.t]));
    const gone = await withTenantForUser(db.app, owner, a.t, (tx) => tx.query(
      "DELETE FROM supahound.read_volume_hours WHERE tenant_id = $1 RETURNING caller", [a.t]));
    expect([changed.length, gone.length]).toEqual([0, 0]);
  });
});
