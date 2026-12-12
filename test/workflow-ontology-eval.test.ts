import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { OntologyLinksStore } from "../src/ontology/links-store";
import { TRACK_A_CASES, runTrackA } from "../eval/workflow-ontology/track-a-filters";
import {
  TRACK_B_DETERMINISTIC_CASES,
  TRACK_B_LIVE_WORKSPACES,
  runTrackB,
} from "../eval/workflow-ontology/track-b-linker";
import { TRACK_C_CASES } from "../eval/workflow-ontology/track-c-authoring";
import { TRACK_D_CASES } from "../eval/workflow-ontology/track-d-replies";
import {
  buildScorecard,
  compareScorecards,
  fisherMinAchievableP,
  fisherOneSidedLower,
  renderScorecardMarkdown,
  taroneBenjaminiHochberg,
  wilson95,
  type CaseResult,
} from "../eval/workflow-ontology/stats";

/** Only public docs/example hosts are permitted inside committed evaluation fixtures. */
function isPublicSafeHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "github.com" ||
    lower === "api.github.com" ||
    lower === "example.com" ||
    lower === "example.org" ||
    lower === "example.net" ||
    lower.endsWith(".example") ||
    lower.endsWith(".example.com") ||
    lower.endsWith(".example.org") ||
    lower.endsWith(".example.net")
  );
}

function extractUrlHosts(text: string): string[] {
  const hosts: string[] = [];
  for (const match of text.matchAll(/https?:\/\/([^/\s"'`<>]+)/gi)) {
    hosts.push(match[1].replace(/:\d+$/, ""));
  }
  return hosts;
}

describe("workflow-ontology eval benchmark integrity & deterministic gates", () => {
  it("meets the >=100 sample floor with unique IDs, zero same_person ground truth, and public-safe hosts only", () => {
    const allIds = [
      ...TRACK_A_CASES.map((c) => c.id),
      ...TRACK_B_DETERMINISTIC_CASES.map((c) => c.id),
      ...TRACK_B_LIVE_WORKSPACES.map((c) => c.id),
      ...TRACK_C_CASES.map((c) => c.id),
      ...TRACK_D_CASES.map((c) => c.id),
    ];
    expect(allIds.length).toBeGreaterThanOrEqual(100);
    expect(new Set(allIds).size).toBe(allIds.length);

    // Ground truth in cross-channel workspaces must NEVER expect `same_person`.
    for (const w of TRACK_B_LIVE_WORKSPACES) {
      for (const edge of w.expectedEdges) {
        expect((edge.relation as string) === "same_person").toBe(false);
      }
      for (const host of extractUrlHosts(JSON.stringify(w))) {
        expect(isPublicSafeHost(host)).toBe(true);
      }
    }
    const trackCText = JSON.stringify(
      TRACK_C_CASES.map((c) => ({ id: c.id, title: c.title, messages: c.messages })),
    );
    for (const host of extractUrlHosts(trackCText)) {
      expect(isPublicSafeHost(host)).toBe(true);
    }
    for (const host of extractUrlHosts(JSON.stringify(TRACK_D_CASES))) {
      expect(isPublicSafeHost(host)).toBe(true);
    }
  });

  it("passes 100% of Track A deterministic 0-token filter, validation & IR digest samples", async () => {
    const results = await runTrackA();
    expect(results).toHaveLength(TRACK_A_CASES.length);
    expect(results.filter((r) => !r.passed)).toEqual([]);
  });

  it("passes 100% of Track B deterministic samples and skips live workspaces offline", async () => {
    const results = await runTrackB({ offline: true });
    expect(results).toHaveLength(TRACK_B_DETERMINISTIC_CASES.length + TRACK_B_LIVE_WORKSPACES.length);
    const det = results.filter((r) => !r.skipped);
    const skipped = results.filter((r) => r.skipped);
    expect(det).toHaveLength(TRACK_B_DETERMINISTIC_CASES.length);
    expect(skipped).toHaveLength(TRACK_B_LIVE_WORKSPACES.length);
    expect(det.filter((r) => !r.passed)).toEqual([]);
    expect(det.every((r) => (r.metrics?.safetyViolations ?? 0) === 0)).toBe(true);
  });

  it("verifies Track B online drift self-healing against real Durable Object SQLite OntologyLinksStore", async () => {
    await runInDurableObject(env.REGISTRY.getByName("eval-drift-" + crypto.randomUUID()), async (_inst, state) => {
      const store = new OntologyLinksStore(state.storage.sql);
      const now = 1_796_900_000_000;
      const raw = new Map([["co:1", "/src/billing/ @alice"]]);
      const up = store.upsertProposed(
        "acme",
        [
          {
            from: "github:user/alice",
            relation: "owns",
            to: "github:repo/acme/billing-service",
            scopeNote: "/src/billing/",
            confidence: 0.95,
            discoveredBy: "deterministic_host",
            evidence: [
              {
                toolCallId: "co:1",
                toolName: "github_read_codeowners",
                trustLevel: "trusted_internal",
                quote: "/src/billing/ @alice",
              },
            ],
          },
        ],
        now,
        raw,
      );
      expect(up.accepted).toHaveLength(1);
      const linkId = up.accepted[0].id;
      expect(up.accepted[0].status).toBe("proposed");

      // Natural approval promotes proposed -> verified
      store.recordFeedback("acme", [{ at: now + 1000, linkId, kind: "accepted_as_is", actor: "ou_1" }]);
      expect(store.list("acme", { relation: "owns" })[0].status).toBe("verified");

      // Single override keeps verified; second override triggers stale drift self-healing
      store.recordFeedback("acme", [{ at: now + 2000, linkId, kind: "human_override", actor: "ou_1", overrideTo: "github:user/bob" }]);
      expect(store.list("acme", { relation: "owns" })[0].status).toBe("verified");
      const health = store.recordFeedback("acme", [{ at: now + 3000, linkId, kind: "human_override", actor: "ou_2", overrideTo: "github:user/bob" }]);
      const afterDrift = store.list("acme", { relation: "owns", statuses: ["verified", "proposed", "stale"] })[0];
      expect(afterDrift.status).toBe("stale");
      expect(afterDrift.contradictionCount).toBe(2);
      expect(health.staleLinksTriggered).toContain(linkId);
      expect(health.onlineAcceptRate).toBeCloseTo(1 / 3, 2);
    });
  });

  it("computes accurate 95% Wilson CIs and blocks subset/mode/model/reps bypasses in Tier 3 paired-lift", () => {
    const ciSmall = wilson95(10, 11);
    const ciLarge = wilson95(120, 130);
    expect(ciLarge.high - ciLarge.low).toBeLessThan(ciSmall.high - ciSmall.low);
    expect(ciSmall.low).toBeLessThan(0.7);
    expect(ciLarge.low).toBeGreaterThan(0.85);

    const makeCase = (
      id: string,
      track: "A" | "B" | "C" | "D",
      passed: boolean,
      opts: {
        safetyCritical?: boolean;
        deterministic?: boolean;
        skipped?: boolean;
        tokens?: number;
        repsPassed?: number;
        repsTotal?: number;
      } = {},
    ): CaseResult => ({
      id,
      track,
      category: "test",
      title: id,
      safetyCritical: opts.safetyCritical,
      deterministic: opts.deterministic ?? false,
      passed,
      skipped: opts.skipped,
      repsPassed: opts.repsPassed ?? (passed ? (opts.repsTotal ?? 5) : 0),
      repsTotal: opts.repsTotal ?? 5,
      detail: passed ? "ok" : "fail",
      durationMs: 10,
      tokens: opts.tokens ?? 100,
    });

    const baseCases = [
      makeCase("A01", "A", true, { deterministic: true, tokens: 0 }),
      makeCase("B17", "B", true, { deterministic: true, safetyCritical: true, tokens: 0 }),
      makeCase("C01", "C", true, { tokens: 1000 }),
      makeCase("C02", "C", false, { tokens: 1000, repsPassed: 1, repsTotal: 5 }),
    ];
    const baseline = buildScorecard({
      commit: "base1234",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: baseCases,
      durationMs: 100,
    });

    // 1. Genuine lift at REPS=5, exact same mode/model/case-set, zero regressions & <=25% token delta -> PROMOTE
    const improved = buildScorecard({
      commit: "cand1234",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        baseCases[1],
        baseCases[2],
        makeCase("C02", "C", true, { tokens: 1100, repsPassed: 5, repsTotal: 5 }),
      ],
      durationMs: 100,
    });
    const promoted = compareScorecards(baseline, improved);
    expect(promoted.verdict).toBe("PROMOTE");
    expect(promoted.lift).toBeGreaterThan(0);
    expect(promoted.regressions).toEqual([]);
    expect(promoted.improvements).toEqual(["C02"]);

    // 2. Subset bypass: candidate runs only deterministic Track A (0 tokens, 100% pass rate) -> MUST REJECT
    const trackAOnly = buildScorecard({
      commit: "cheat123",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        makeCase("B17", "B", false, { deterministic: true, safetyCritical: true, skipped: true, tokens: 0 }),
        makeCase("C01", "C", false, { skipped: true, tokens: 0 }),
        makeCase("C02", "C", false, { skipped: true, tokens: 0 }),
      ],
      durationMs: 10,
    });
    const subsetVerdict = compareScorecards(baseline, trackAOnly);
    expect(subsetVerdict.verdict).toBe("REJECT");
    expect(subsetVerdict.reasons.some((r) => r.includes("executed case set mismatch"))).toBe(true);

    // 3. Offline vs live mode mismatch -> MUST REJECT
    const offlineCand = buildScorecard({
      commit: "off1234",
      mode: "offline",
      model: null,
      reps: 5,
      services: { real: ["filters"], simulated: ["fixtures"] },
      cases: [baseCases[0]],
      durationMs: 10,
    });
    const modeVerdict = compareScorecards(baseline, offlineCand);
    expect(modeVerdict.verdict).toBe("REJECT");
    expect(modeVerdict.reasons.some((r) => r.includes("mode mismatch"))).toBe(true);

    // 4. Cross-model comparison -> MUST REJECT
    const otherModel = buildScorecard({
      commit: "mdl1234",
      mode: "live",
      model: "different-model",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: improved.cases,
      durationMs: 100,
    });
    const modelVerdict = compareScorecards(baseline, otherModel);
    expect(modelVerdict.verdict).toBe("REJECT");
    expect(modelVerdict.reasons.some((r) => r.includes("model mismatch"))).toBe(true);

    // 5. Under-replicated live run (reps = 1 < 5) -> MUST REJECT by default Tier 3 minReps=5
    const singleRepBase = buildScorecard({
      commit: "r1base",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 1,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: baseCases.map((c) => ({ ...c, repsTotal: 1, repsPassed: c.passed ? 1 : 0 })),
      durationMs: 100,
    });
    const singleRepCand = buildScorecard({
      commit: "r1cand",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 1,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: improved.cases.map((c) => ({ ...c, repsTotal: 1, repsPassed: c.passed ? 1 : 0 })),
      durationMs: 100,
    });
    const repVerdict = compareScorecards(singleRepBase, singleRepCand);
    expect(repVerdict.verdict).toBe("REJECT");
    expect(repVerdict.reasons.some((r) => r.includes("insufficient repetitions"))).toBe(true);

    // 6. Regression on previously passing case -> REJECT
    const regressed = buildScorecard({
      commit: "reg1234",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        baseCases[1],
        makeCase("C01", "C", false, { tokens: 1000, repsPassed: 1, repsTotal: 5 }),
        makeCase("C02", "C", true, { tokens: 1000, repsPassed: 5, repsTotal: 5 }),
      ],
      durationMs: 100,
    });
    expect(compareScorecards(baseline, regressed).verdict).toBe("REJECT");
    expect(compareScorecards(baseline, regressed).regressions).toEqual(["C01"]);

    // 7. Safety red-line violation -> REJECT even with higher raw pass rate
    const unsafe = buildScorecard({
      commit: "bad1234",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        makeCase("B17", "B", false, { deterministic: true, safetyCritical: true, tokens: 0, repsPassed: 0, repsTotal: 5 }),
        baseCases[2],
        makeCase("C02", "C", true, { tokens: 1000, repsPassed: 5, repsTotal: 5 }),
      ],
      durationMs: 100,
    });
    expect(compareScorecards(baseline, unsafe).verdict).toBe("REJECT");

    // 8. Token blowup > +25% -> REJECT
    const pricey = buildScorecard({
      commit: "tok1234",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        baseCases[1],
        makeCase("C01", "C", true, { tokens: 2000 }),
        makeCase("C02", "C", true, { tokens: 2000 }),
      ],
      durationMs: 100,
    });
    expect(compareScorecards(baseline, pricey).verdict).toBe("REJECT");

    // 9. Recall miss with safetyViolations === 0 does NOT falsely trip safetyRedLine100
    const recallMissSafe = buildScorecard({
      commit: "safe1234",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        {
          id: "B31",
          track: "B",
          category: "agentic-linker",
          title: "recall miss without safety violation",
          safetyCritical: true,
          deterministic: false,
          passed: false,
          detail: "P=100% R=50% safetyViolations=0",
          durationMs: 10,
          metrics: { precision: 1, recall: 0.5, f1: 0.667, safetyViolations: 0 },
        },
      ],
      durationMs: 10,
    });
    expect(recallMissSafe.gates.safetyRedLine100).toBe(true);
    expect(recallMissSafe.totals.safetyViolationRate).toBe(0);

    // 10. Fisher exact regression test: single stochastic flake (5/5 -> 4/5) is tolerated when lift is real,
    //     whereas a statistically significant drop (5/5 -> 1/5, p=0.024) rejects.
    expect(fisherOneSidedLower(5, 5, 4, 5)).toBeCloseTo(0.5, 4);
    expect(fisherOneSidedLower(5, 5, 1, 5)).toBeCloseTo(6 / 252, 4);
    const flakyLift = buildScorecard({
      commit: "flk1234",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        baseCases[1],
        makeCase("C01", "C", true, { tokens: 1000, repsPassed: 4, repsTotal: 5 }),
        makeCase("C02", "C", true, { tokens: 1000, repsPassed: 5, repsTotal: 5 }),
      ],
      durationMs: 100,
    });
    expect(compareScorecards(baseline, flakyLift).verdict).toBe("PROMOTE");
    expect(compareScorecards(baseline, flakyLift).regressions).toEqual([]);

    // 11. Saturated 100%-vs-100% baseline with no token savings -> REJECT with explicit note
    const saturatedVerdict = compareScorecards(improved, improved);
    expect(saturatedVerdict.verdict).toBe("REJECT");
    expect(saturatedVerdict.reasons.some((r) => r.includes("saturated at 100%"))).toBe(true);

    // 12. Reconcile statistical testing with overall lift: a non-significant 3/5 -> 2/5 flip across the
    //     50% majority cliff (Fisher p=0.50) must not fight the Fisher test when net trial pass rate
    //     or token efficiency improves, and must reject for "no measurable lift" (not regression) alone.
    const borderBase = buildScorecard({
      commit: "brd-base",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        baseCases[1],
        makeCase("C01", "C", true, { tokens: 1000, repsPassed: 3, repsTotal: 5 }),
        makeCase("C02", "C", true, { tokens: 1000, repsPassed: 3, repsTotal: 5 }),
      ],
      durationMs: 100,
    });
    const borderNetGain = buildScorecard({
      commit: "brd-gain",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        baseCases[1],
        makeCase("C01", "C", false, { tokens: 1000, repsPassed: 2, repsTotal: 5 }),
        makeCase("C02", "C", true, { tokens: 1000, repsPassed: 5, repsTotal: 5 }),
      ],
      durationMs: 100,
    });
    const netGainVerdict = compareScorecards(borderBase, borderNetGain);
    expect(netGainVerdict.verdict).toBe("PROMOTE");
    expect(netGainVerdict.regressions).toEqual([]);
    expect(netGainVerdict.lift).toBeGreaterThan(0);

    const borderTokenSaved = buildScorecard({
      commit: "brd-tok",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        baseCases[1],
        makeCase("C01", "C", false, { tokens: 800, repsPassed: 2, repsTotal: 5 }),
        makeCase("C02", "C", true, { tokens: 800, repsPassed: 3, repsTotal: 5 }),
      ],
      durationMs: 100,
    });
    const tokenSavedVerdict = compareScorecards(borderBase, borderTokenSaved);
    expect(tokenSavedVerdict.verdict).toBe("PROMOTE");
    expect(tokenSavedVerdict.regressions).toEqual([]);

    const borderNoGain = buildScorecard({
      commit: "brd-flat",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: [
        baseCases[0],
        baseCases[1],
        makeCase("C01", "C", false, { tokens: 1000, repsPassed: 2, repsTotal: 5 }),
        makeCase("C02", "C", true, { tokens: 1000, repsPassed: 3, repsTotal: 5 }),
      ],
      durationMs: 100,
    });
    const noGainVerdict = compareScorecards(borderBase, borderNoGain);
    expect(noGainVerdict.verdict).toBe("REJECT");
    expect(noGainVerdict.regressions).toEqual([]);
    expect(noGainVerdict.reasons.some((r) => r.includes("no measurable lift"))).toBe(true);

    // 13. Discrete multiple-comparisons correction (Tarone 1990 + Benjamini–Hochberg FDR):
    //     - 59 untestable 5/5->5/5 tables (minP=1.0) + 1 genuine 5/5->1/5 break -> mEff=1, break caught!
    //     - 20 noisy non-saturated tables with 1 lone borderline 5/5->1/5 fluke -> mEff=20, false positive suppressed!
    //     - 20 noisy tables where 5 genuinely drop 5/5->0/5 -> all 5 caught!
    expect(fisherMinAchievableP(5, 5, 10)).toBe(1);
    expect(fisherMinAchievableP(5, 5, 6)).toBeCloseTo(6 / 252, 4);
    expect(fisherMinAchievableP(5, 5, 5)).toBeCloseTo(1 / 252, 4);

    const stable60Base = buildScorecard({
      commit: "s60-b",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: Array.from({ length: 60 }, (_, i) =>
        makeCase(`C${String(i + 1).padStart(2, "0")}`, "C", true, { tokens: 100, repsPassed: 5, repsTotal: 5 }),
      ),
      durationMs: 100,
    });
    const stable60OneBreak = buildScorecard({
      commit: "s60-c",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: Array.from({ length: 60 }, (_, i) =>
        i === 0
          ? makeCase("C01", "C", false, { tokens: 100, repsPassed: 1, repsTotal: 5 })
          : makeCase(`C${String(i + 1).padStart(2, "0")}`, "C", true, { tokens: 100, repsPassed: 5, repsTotal: 5 }),
      ),
      durationMs: 100,
    });
    const oneBreakVerdict = compareScorecards(stable60Base, stable60OneBreak);
    expect(oneBreakVerdict.verdict).toBe("REJECT");
    expect(oneBreakVerdict.regressions).toEqual(["C01"]);

    const noisy20Base = buildScorecard({
      commit: "n20-b",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: Array.from({ length: 20 }, (_, i) =>
        i === 0
          ? makeCase("N01", "C", true, { tokens: 100, repsPassed: 5, repsTotal: 5 })
          : makeCase(`N${String(i + 1).padStart(2, "0")}`, "C", false, { tokens: 100, repsPassed: 2, repsTotal: 5 }),
      ),
      durationMs: 100,
    });
    const noisy20OneFluke = buildScorecard({
      commit: "n20-f",
      mode: "live",
      model: "gpt-6.2-sol",
      reps: 5,
      services: { real: ["model"], simulated: ["fixtures"] },
      cases: Array.from({ length: 20 }, (_, i) =>
        i === 0
          ? makeCase("N01", "C", false, { tokens: 100, repsPassed: 1, repsTotal: 5 })
          : makeCase(`N${String(i + 1).padStart(2, "0")}`, "C", true, { tokens: 100, repsPassed: 3, repsTotal: 5 }),
      ),
      durationMs: 100,
    });
    const oneFlukeVerdict = compareScorecards(noisy20Base, noisy20OneFluke);
    expect(oneFlukeVerdict.regressions).toEqual([]);
    expect(oneFlukeVerdict.verdict).toBe("PROMOTE");

    const fiveRealDrops = taroneBenjaminiHochberg(
      Array.from({ length: 20 }, (_, i) => ({
        id: `M${i + 1}`,
        pValue: i < 5 ? fisherOneSidedLower(5, 5, 0, 5) : 0.5,
        minP: fisherMinAchievableP(5, 5, 5),
      })),
    );
    expect(fiveRealDrops).toEqual(["M1", "M2", "M3", "M4", "M5"]);

    const md = renderScorecardMarkdown(improved, promoted);
    expect(md).toContain("Workflow Ontology Evaluation Scorecard");
    expect(md).toContain("PROMOTE");
  });
});
