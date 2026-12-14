export function scoreRisk({
  coneSize = 1,
  maxRepoFiles = 100,
  irreversibility = 0.1,
  probeStrength = 0.85,
  ambiguity = 0.0,
  priorFailures = 0,
} = {}) {
  const safeCone = Math.max(1, Number(coneSize) || 1);
  const safeMax = Math.max(10, Number(maxRepoFiles) || 100);
  const blast = Math.min(1, Math.log2(1 + safeCone) / Math.log2(1 + safeMax));
  const irrev = Math.min(1, Math.max(0, Number(irreversibility) || 0));
  const oracleGap = 1 - Math.min(1, Math.max(0, Number(probeStrength) ?? 0.85));
  const ambig = Math.min(1, Math.max(0, Number(ambiguity) || 0));
  const failurePenalty = Math.min(0.60, Math.max(0, Number(priorFailures) || 0) * 0.32);

  const rawRisk = 0.30 * blast + 0.25 * irrev + 0.25 * oracleGap + 0.20 * ambig + failurePenalty;
  const risk = Number(Math.min(1, Math.max(0, rawRisk)).toFixed(4));

  // Token-Optimal Graduated Escalation (W-ebefe66c61 + W-f771d50ed6):
  // Low risk -> T0 (1-shot, 0-Critic). Low-risk repair or medium risk -> T1 (1 strong builder + blind prober).
  // High risk or medium-risk repair -> T2 (K=2 Arena including subtraction/lubrication candidate).
  if (risk < 0.35 && priorFailures === 0) {
    return {
      risk,
      breakdown: { blast, irrev, oracleGap, ambig, failurePenalty },
      tier: 'T0_DIRECT',
      kCandidates: 1,
      runBlindProber: false,
      includeSubtractionCandidate: false,
      modelTier: safeCone <= 2 && irrev <= 0.15 ? 'fast' : 'strong',
      requireHoldout: false,
      runConeMutation: false,
    };
  }

  if (risk < 0.68) {
    return {
      risk,
      breakdown: { blast, irrev, oracleGap, ambig, failurePenalty },
      tier: 'T1_BLIND_PROBE',
      kCandidates: 1,
      runBlindProber: true,
      includeSubtractionCandidate: false,
      modelTier: 'strong',
      requireHoldout: true,
      runConeMutation: false,
    };
  }

  return {
    risk,
    breakdown: { blast, irrev, oracleGap, ambig, failurePenalty },
    tier: 'T2_CONTRACT_ARENA',
    kCandidates: 2,
    runBlindProber: true,
    includeSubtractionCandidate: true,
    modelTier: 'deep',
    requireHoldout: true,
    runConeMutation: true,
  };
}
