import { describe, expect, it } from "vitest";
import { DEFAULT_LIFECYCLE_POLICY, evaluateLifecycle, LifecyclePolicy, renewalDueAt } from "./lifecycle.js";

const now = new Date("2026-12-08T12:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
const created = daysAgo(200);
const reported = daysAgo(0);

describe("idle teardown", () => {
  it("never treats unknown traffic as idle", () => {
    const v = evaluateLifecycle(DEFAULT_LIFECYCLE_POLICY, { tier: "dev", projectCreatedAt: created }, now);
    expect(v.state).toBe("active");
    expect(v.state === "active" && v.note).toMatch(/not reported/);
  });

  it("ignores stale traffic reports", () => {
    const v = evaluateLifecycle(
      DEFAULT_LIFECYCLE_POLICY,
      { tier: "dev", projectCreatedAt: created, traffic: { source: "hubble", requests24h: 0, lastRequestAt: daysAgo(60) }, reportedAt: daysAgo(3) },
      now,
    );
    expect(v.state).toBe("active");
  });

  it("keeps environments with requests today", () => {
    const v = evaluateLifecycle(
      DEFAULT_LIFECYCLE_POLICY,
      { tier: "dev", projectCreatedAt: created, traffic: { source: "traefik", requests24h: 5 }, reportedAt: reported },
      now,
    );
    expect(v.state).toBe("active");
  });

  it("warns in the last week and is due after the idle period", () => {
    const facts = (lastRequest: number) => ({
      tier: "dev" as const,
      projectCreatedAt: created,
      traffic: { source: "hubble", requests24h: 0, lastRequestAt: daysAgo(lastRequest) },
      reportedAt: reported,
    });
    expect(evaluateLifecycle(DEFAULT_LIFECYCLE_POLICY, facts(3), now).state).toBe("active");
    expect(evaluateLifecycle(DEFAULT_LIFECYCLE_POLICY, facts(10), now).state).toBe("warning");
    const due = evaluateLifecycle(DEFAULT_LIFECYCLE_POLICY, facts(20), now);
    expect(due.state).toBe("due");
    expect(due.reasons[0]).toMatchObject({ kind: "idle", source: "hubble" });
  });

  it("counts a recent deploy as activity", () => {
    const v = evaluateLifecycle(
      DEFAULT_LIFECYCLE_POLICY,
      { tier: "dev", projectCreatedAt: created, lastActivityAt: daysAgo(1), traffic: { source: "hubble", requests24h: 0, lastRequestAt: daysAgo(90) }, reportedAt: reported },
      now,
    );
    expect(v.state).toBe("active");
  });

  it("leaves prod alone by default", () => {
    const v = evaluateLifecycle(
      DEFAULT_LIFECYCLE_POLICY,
      { tier: "prod", projectCreatedAt: created, traffic: { source: "hubble", requests24h: 0, lastRequestAt: daysAgo(300) }, reportedAt: reported },
      now,
    );
    expect(v).toEqual({ state: "active", reasons: [] });
  });
});

describe("renewal", () => {
  const policy = LifecyclePolicy.parse({ ...DEFAULT_LIFECYCLE_POLICY, renewal: { enabled: true, everyDays: 90, tiers: ["dev", "test", "stage"] } });

  it("is due everyDays after the last renewal or project creation", () => {
    expect(renewalDueAt(policy, created, daysAgo(10))?.toISOString()).toBe(new Date(daysAgo(10).getTime() + 90 * 86_400_000).toISOString());
    expect(evaluateLifecycle(policy, { tier: "dev", projectCreatedAt: created }, now).state).toBe("due");
    expect(evaluateLifecycle(policy, { tier: "dev", projectCreatedAt: created, lastRenewedAt: daysAgo(85) }, now).state).toBe("warning");
    expect(evaluateLifecycle(policy, { tier: "dev", projectCreatedAt: created, lastRenewedAt: daysAgo(10) }, now).state).toBe("active");
  });

  it("only applies to the chosen tiers", () => {
    expect(evaluateLifecycle(policy, { tier: "prod", projectCreatedAt: created }, now).state).toBe("active");
  });

  it("is off by default", () => {
    expect(renewalDueAt(DEFAULT_LIFECYCLE_POLICY, created)).toBeUndefined();
  });
});
