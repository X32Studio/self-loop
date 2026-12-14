const T1_THRESHOLD = 0.35;
const T2_THRESHOLD = 0.68;

function unit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
}

/**
 * Prices one attempt at a claim.
 *
 * The weighted composite can only raise the price: what the author declared (`declaredRisk`, or the
 * `irreversibility` it is usually passed as) is a floor, so a claim declared at 0.85 is arena-priced
 * on its first attempt no matter how small its cone is. A failed attempt adds its penalty on top.
 *
 * `breakdown` echoes the inputs under the names they came in by, so a caller may store it and pass
 * it back unchanged.
 */
export function scoreRisk({
  coneSize = 1,
  maxRepoFiles = 100,
  irreversibility = 0.1,
  probeStrength = 0.85,
  ambiguity = 0.0,
  priorFailures = 0,
  declaredRisk = null,
} = {}) {
  const safeCone = Math.max(1, Number(coneSize) || 1);
  const safeMax = Math.max(10, Number(maxRepoFiles) || 100);
  const blast = Math.min(1, Math.log2(1 + safeCone) / Math.log2(1 + safeMax));
  const irrev = unit(irreversibility, 0);
  const strength = unit(probeStrength, 0.85);
  const oracleGap = 1 - strength;
  const ambig = unit(ambiguity, 0);
  const failures = Math.max(0, Number(priorFailures) || 0);
  const failurePenalty = Math.min(0.60, failures * 0.32);
  const declaredFloor = Math.max(irrev, unit(declaredRisk, 0));

  const composite = 0.30 * blast + 0.25 * irrev + 0.25 * oracleGap + 0.20 * ambig;
  const risk = Number(Math.min(1, Math.max(composite, declaredFloor) + failurePenalty).toFixed(4));
  const breakdown = { blast, irreversibility: irrev, probeStrength: strength, oracleGap, ambiguity: ambig, failurePenalty };

  // Token-Optimal Graduated Escalation (W-ebefe66c61 + W-f771d50ed6):
  // Low risk -> T0 (1-shot, 0-Critic). Low-risk repair or medium risk -> T1 (1 strong builder + blind prober).
  // High risk or medium-risk repair -> T2 (K=2 Arena including subtraction/lubrication candidate).
  if (risk < T1_THRESHOLD && failures === 0) {
    return {
      risk,
      breakdown,
      tier: 'T0_DIRECT',
      kCandidates: 1,
      runBlindProber: false,
      includeSubtractionCandidate: false,
      modelTier: safeCone <= 2 && irrev <= 0.15 ? 'fast' : 'strong',
      requireHoldout: false,
      runConeMutation: false,
    };
  }

  if (risk < T2_THRESHOLD) {
    return {
      risk,
      breakdown,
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
    breakdown,
    tier: 'T2_CONTRACT_ARENA',
    kCandidates: 2,
    runBlindProber: true,
    includeSubtractionCandidate: true,
    modelTier: 'deep',
    requireHoldout: true,
    runConeMutation: true,
  };
}
