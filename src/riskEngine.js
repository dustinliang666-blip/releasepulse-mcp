export const RISK_LEVELS = Object.freeze(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
    this.code = "VALIDATION_ERROR";
    this.statusCode = 400;
  }
}

const PRIORITY_SCORES = Object.freeze({
  lowest: 5,
  low: 12,
  medium: 25,
  high: 42,
  highest: 58,
  critical: 62,
  blocker: 65,
});

const REGRESSION_KEYWORDS = Object.freeze([
  { term: "hotfix", weight: 14 },
  { term: "rollback", weight: 16 },
  { term: "revert", weight: 14 },
  { term: "outage", weight: 18 },
  { term: "incident", weight: 15 },
  { term: "migration", weight: 14 },
  { term: "schema", weight: 12 },
  { term: "auth", weight: 12 },
  { term: "security", weight: 14 },
  { term: "breaking", weight: 15 },
  { term: "sev1", weight: 18 },
  { term: "p0", weight: 16 },
  { term: "prod", weight: 10 },
]);

const LIMITS = Object.freeze({
  issueKey: 128,
  summary: 512,
  description: 10_000,
  priority: 32,
  releaseTag: 128,
  labels: 50,
  criticalModules: 50,
  name: 128,
  changedFiles: 500,
  path: 512,
  boundaries: 50,
  prefixesPerBoundary: 32,
  checklistItems: 100,
});

const DEFAULT_SERVICE_BOUNDARIES = new Map([
  ["auth", ["auth/", "src/auth/", "iam/", "rbac/", "security/"]],
  ["billing", ["billing/", "payments/", "checkout/", "invoice/"]],
  ["database", ["migrations/", "db/", "schema/", "sql/"]],
  ["api", ["api/", "routes/", "controllers/", "gateway/"]],
  ["infra", ["infra/", "terraform/", "k8s/", "deploy/", ".github/"]],
  ["ui", ["ui/", "web/", "frontend/", "components/"]],
]);

const PR_FLAG_KEYS = ["touchesCorePath", "touchesMigration", "touchesPermissions", "lowTestCoverage"];

const CORE_PATH_PATTERNS = [
  /(^|\/)(core|kernel|engine|gateway|runtime)(\/|$)/i,
  /(^|\/)(manifest\.ya?ml|index\.[jt]s|server\.[jt]s|app\.[jt]s)$/i,
];

const MIGRATION_PATH_PATTERNS = [
  /(^|\/)(migration|migrations|migrate|schema|ddl)(\/|$)/i,
  /\.sql$/i,
];

const PERMISSION_PATH_PATTERNS = [
  /(^|\/)(auth|rbac|acl|permission|permissions|scope|scopes|iam|policy|policies)(\/|$)/i,
];

function assertPlainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(`${label} must be a non-null plain object.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ValidationError(`${label} must be a non-null plain object.`);
  }
}

function readString(value, label, maxLength) {
  if (typeof value !== "string") {
    throw new ValidationError(`${label} must be a string.`);
  }
  if (value.length > maxLength) {
    throw new ValidationError(`${label} must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function readIssueKey(value, label) {
  const key = readString(value, label, LIMITS.issueKey);
  if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(key)) {
    throw new ValidationError(`${label} must be a Jira issue key (for example, PROJ-101).`);
  }
  return key;
}

function assertArray(value, label, maxLength) {
  if (!Array.isArray(value)) {
    throw new ValidationError(`${label} must be an array.`);
  }
  if (value.length > maxLength) {
    throw new ValidationError(`${label} must have at most ${maxLength} items.`);
  }
}

function readStringArray(value, label, maxItems, maxItemLength) {
  assertArray(value, label, maxItems);
  return Array.from(value, (item, index) => {
    const itemLabel = `${label}[${index}]`;
    const text = readString(item, itemLabel, maxItemLength);
    if (!text) {
      throw new ValidationError(`${itemLabel} must be a non-empty string.`);
    }
    return text;
  });
}

function readCount(value, label) {
  if (value === undefined) {
    return 0;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

function clampScore(score) {
  return Math.max(0, Math.min(100, Math.round(score)));
}

function scoreToLevel(score) {
  if (score >= 75) return "CRITICAL";
  if (score >= 50) return "HIGH";
  if (score >= 25) return "MEDIUM";
  return "LOW";
}

function normalizePath(filePath) {
  // Canonicalize separators first, then strip every leading "./" segment and
  // leading "/" so "src/x.js", "./src/x.js", ".//src/x.js", "/src/x.js" and
  // "src\\x.js" all canonicalize to the same key.
  let normalized = filePath.replace(/\\/g, "/");
  let previous;
  do {
    previous = normalized;
    normalized = normalized.replace(/^\.?\//, "");
  } while (normalized !== previous);
  return normalized;
}

function normalizePathEntry(filePath, label) {
  const normalized = normalizePath(filePath);
  if (!normalized) {
    throw new ValidationError(`${label} must not normalize to an empty path.`);
  }
  return normalized;
}

function readServiceBoundaries(value) {
  assertPlainObject(value, "serviceBoundaries");
  const names = Object.keys(value);
  if (names.length > LIMITS.boundaries) {
    throw new ValidationError(`serviceBoundaries must have at most ${LIMITS.boundaries} entries.`);
  }

  const boundaries = new Map();
  for (const name of names) {
    if (!readString(name, "serviceBoundaries name", LIMITS.name)) {
      throw new ValidationError("serviceBoundaries names must be non-empty strings.");
    }
    const prefixes = readStringArray(
      value[name], `serviceBoundaries.${name}`, LIMITS.prefixesPerBoundary, LIMITS.path
    );
    const normalizedPrefixes = [];
    for (const prefix of prefixes) {
      const normalized = normalizePathEntry(prefix, `serviceBoundaries.${name} prefix`);
      if (!normalizedPrefixes.includes(normalized)) {
        normalizedPrefixes.push(normalized);
      }
    }
    boundaries.set(name, normalizedPrefixes);
  }
  return boundaries;
}

export function analyzeIssueRisk(input) {
  assertPlainObject(input, "input");

  const issueKey = readIssueKey(input.issueKey, "issueKey");
  const summary = readString(input.summary ?? "", "summary", LIMITS.summary);
  const description = readString(input.description ?? "", "description", LIMITS.description);
  // Jira can omit the priority or send a blank string; fall back to "Medium"
  // rather than rejecting a resolvable issue.
  const priorityRaw = readString(input.priority ?? "Medium", "priority", LIMITS.priority) || "Medium";
  const priorityKey = priorityRaw.toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PRIORITY_SCORES, priorityKey)) {
    throw new ValidationError(
      `priority must be one of: ${Object.keys(PRIORITY_SCORES).join(", ")}.`
    );
  }

  const labels = readStringArray(input.labels ?? [], "labels", LIMITS.labels, LIMITS.name);
  const linkedPrCount = readCount(input.linkedPrCount, "linkedPrCount");
  const dependencyCount = readCount(input.dependencyCount, "dependencyCount");
  const criticalModules = readStringArray(
    input.criticalModules ?? [], "criticalModules", LIMITS.criticalModules, LIMITS.name
  );

  let rawScore = PRIORITY_SCORES[priorityKey];
  const drivers = [`priority:${priorityRaw}`];

  const searchableText = `${summary} ${description} ${labels.join(" ")}`.toLowerCase();
  let keywordBonus = 0;
  for (const { term, weight } of REGRESSION_KEYWORDS) {
    const pattern = new RegExp(`\\b${term}\\b`, "i");
    if (pattern.test(searchableText)) {
      keywordBonus += weight;
      drivers.push(`keyword:${term}`);
    }
  }
  rawScore += Math.min(35, keywordBonus);

  if (linkedPrCount > 0) {
    rawScore += Math.min(12, linkedPrCount * 3);
    drivers.push(`linkedPrCount:${linkedPrCount}`);
  }

  if (dependencyCount > 0) {
    rawScore += Math.min(15, dependencyCount * 4);
    drivers.push(`dependencyCount:${dependencyCount}`);
  }

  if (criticalModules.length > 0) {
    rawScore += Math.min(20, criticalModules.length * 7);
    drivers.push(`criticalModules:${criticalModules.join(",")}`);
  }

  const riskScore = clampScore(rawScore);
  const riskLevel = scoreToLevel(riskScore);

  const mitigations = [];
  if (riskLevel === "CRITICAL" || riskLevel === "HIGH") {
    mitigations.push("Require two-reviewer sign-off and staged canary rollout.");
  }
  if (drivers.some((d) => d === "keyword:migration" || d === "keyword:schema")) {
    mitigations.push("Verify backward-compatible schema migration and snapshot before deploy.");
  }
  if (drivers.some((d) => d === "keyword:auth" || d === "keyword:security")) {
    mitigations.push("Run permission and auth regression suite prior to merge.");
  }
  if (dependencyCount > 0) {
    mitigations.push("Confirm upstream and downstream dependency freeze order.");
  }
  if (mitigations.length === 0) {
    mitigations.push("Standard CI checks and post-deploy health verification.");
  }

  return {
    issueKey,
    riskScore,
    riskLevel,
    drivers,
    mitigations,
  };
}

export function mapPrBlastRadius(input) {
  assertPlainObject(input, "input");

  // Normalize separators, leading "./" and "/", then dedupe: "src/x.js",
  // "./src/x.js", "/src/x.js" and "src\\x.js" are the same file and must not
  // inflate fileCount or blast scoring.
  const rawFiles = readStringArray(
    input.changedFiles, "changedFiles", LIMITS.changedFiles, LIMITS.path
  );
  const changedFiles = [];
  for (let i = 0; i < rawFiles.length; i += 1) {
    const normalized = normalizePathEntry(rawFiles[i], `changedFiles[${i}]`);
    if (!changedFiles.includes(normalized)) {
      changedFiles.push(normalized);
    }
  }

  const testCoveragePct = input.testCoveragePct ?? null;
  if (testCoveragePct !== null && (!Number.isFinite(testCoveragePct) || testCoveragePct < 0 || testCoveragePct > 100)) {
    throw new ValidationError("testCoveragePct must be a finite number between 0 and 100.");
  }

  const serviceBoundaries = input.serviceBoundaries == null
    ? DEFAULT_SERVICE_BOUNDARIES
    : readServiceBoundaries(input.serviceBoundaries);

  const subsystemSet = new Set();
  let touchesCorePath = false;
  let touchesMigration = false;
  let touchesPermissions = false;

  for (const file of changedFiles) {
    let matchedBoundary = false;
    for (const [subsystem, prefixes] of serviceBoundaries) {
      if (prefixes.some((prefix) => file.startsWith(prefix))) {
        subsystemSet.add(subsystem);
        matchedBoundary = true;
      }
    }
    if (!matchedBoundary) {
      const separator = file.indexOf("/");
      const topSegment = separator === -1 ? "" : file.slice(0, separator).trim();
      subsystemSet.add(topSegment || "root");
    }

    if (CORE_PATH_PATTERNS.some((re) => re.test(file))) {
      touchesCorePath = true;
    }
    if (MIGRATION_PATH_PATTERNS.some((re) => re.test(file))) {
      touchesMigration = true;
    }
    if (PERMISSION_PATH_PATTERNS.some((re) => re.test(file))) {
      touchesPermissions = true;
    }
  }

  const subsystems = Array.from(subsystemSet).sort();
  const lowTestCoverage = testCoveragePct !== null && testCoveragePct < 70;

  let rawBlast = 0;
  if (changedFiles.length > 0) {
    rawBlast += Math.min(25, changedFiles.length * 3);
    rawBlast += Math.min(20, subsystems.length * 6);
  }
  if (touchesCorePath) rawBlast += 22;
  if (touchesMigration) rawBlast += 24;
  if (touchesPermissions) rawBlast += 22;
  if (lowTestCoverage && changedFiles.length > 0) {
    rawBlast += 15;
  }

  const blastScore = clampScore(rawBlast);
  const blastLevel = scoreToLevel(blastScore);

  const reviewChecklist = [];
  if (changedFiles.length === 0) {
    reviewChecklist.push("No changed files provided; confirm PR diff is populated before merge.");
  }
  if (touchesCorePath) {
    reviewChecklist.push("Core path modified: require architecture owner review.");
  }
  if (touchesMigration) {
    reviewChecklist.push("Migration detected: verify expand-and-contract safety and rollback script.");
  }
  if (touchesPermissions) {
    reviewChecklist.push("Permission/auth path modified: verify least-privilege scopes and negative tests.");
  }
  if (lowTestCoverage) {
    reviewChecklist.push(`Test coverage (${testCoveragePct}%) is below 70%: add targeted unit/integration tests.`);
  }
  if (reviewChecklist.length === 0) {
    reviewChecklist.push("Verify unit tests pass and module boundaries remain clean.");
  }

  return {
    fileCount: changedFiles.length,
    subsystems,
    blastScore,
    blastLevel,
    flags: {
      touchesCorePath,
      touchesMigration,
      touchesPermissions,
      lowTestCoverage,
    },
    reviewChecklist,
  };
}

function readScoredItem(item, label, scoreField, levelField) {
  assertPlainObject(item, label);
  const score = item[scoreField];
  if (!Object.hasOwn(item, scoreField) || !Number.isInteger(score) || score < 0 || score > 100) {
    throw new ValidationError(`${label}.${scoreField} must be an integer between 0 and 100.`);
  }
  const level = scoreToLevel(score);
  if (Object.hasOwn(item, levelField) && item[levelField] !== level) {
    throw new ValidationError(`${label}.${levelField} must be ${level} for ${scoreField} ${score}.`);
  }
  return { score, level };
}

function readIssueAnalysis(issue, index) {
  const label = `issueAnalyses[${index}]`;
  const { score, level } = readScoredItem(issue, label, "riskScore", "riskLevel");
  const key = readIssueKey(issue.issueKey, `${label}.issueKey`);
  if (Object.hasOwn(issue, "drivers")) {
    const maxDriverLength = LIMITS.criticalModules * (LIMITS.name + 1) + "criticalModules:".length;
    readStringArray(issue.drivers, `${label}.drivers`, 32, maxDriverLength);
  }
  if (Object.hasOwn(issue, "mitigations")) {
    readStringArray(issue.mitigations, `${label}.mitigations`, 32, LIMITS.path);
  }
  return { key, score, level };
}

function readPrBlastMap(pr, index) {
  const label = `prBlastMaps[${index}]`;
  const { score, level } = readScoredItem(pr, label, "blastScore", "blastLevel");
  const { flags } = pr;
  assertPlainObject(flags, `${label}.flags`);
  for (const flag of PR_FLAG_KEYS) {
    if (!Object.hasOwn(flags, flag) || typeof flags[flag] !== "boolean") {
      throw new ValidationError(`${label}.flags.${flag} must be a boolean.`);
    }
  }
  if (Object.keys(flags).length !== PR_FLAG_KEYS.length) {
    throw new ValidationError(`${label}.flags contains an unknown flag.`);
  }
  if (Object.hasOwn(pr, "fileCount") &&
      (!Number.isInteger(pr.fileCount) || pr.fileCount < 0 || pr.fileCount > LIMITS.changedFiles)) {
    throw new ValidationError(`${label}.fileCount must be an integer between 0 and ${LIMITS.changedFiles}.`);
  }
  if (Object.hasOwn(pr, "subsystems")) {
    readStringArray(pr.subsystems, `${label}.subsystems`, LIMITS.changedFiles + LIMITS.boundaries, LIMITS.path);
  }
  if (Object.hasOwn(pr, "reviewChecklist")) {
    readStringArray(pr.reviewChecklist, `${label}.reviewChecklist`, 32, LIMITS.path);
  }
  return { score, level, flags };
}

export function buildReleaseChecklist(input) {
  assertPlainObject(input, "input");

  const releaseTag = readString(input.releaseTag ?? "untagged", "releaseTag", LIMITS.releaseTag) || "untagged";
  const issueAnalyses = input.issueAnalyses ?? [];
  const prBlastMaps = input.prBlastMaps ?? [];
  assertArray(issueAnalyses, "issueAnalyses", LIMITS.checklistItems);
  assertArray(prBlastMaps, "prBlastMaps", LIMITS.checklistItems);

  const blockers = [];
  let maxRiskScore = 0;
  let maxBlastScore = 0;
  let highCount = 0;
  let mediumCount = 0;
  let hasMigration = false;
  let hasPermissions = false;

  for (let i = 0; i < issueAnalyses.length; i += 1) {
    const { key, score, level } = readIssueAnalysis(issueAnalyses[i], i);
    maxRiskScore = Math.max(maxRiskScore, score);

    if (level === "CRITICAL") {
      blockers.push(`CRITICAL issue risk on ${key} (score ${score}).`);
    } else if (level === "HIGH") {
      highCount += 1;
    } else if (level === "MEDIUM") {
      mediumCount += 1;
    }
  }

  for (let i = 0; i < prBlastMaps.length; i += 1) {
    const { score, level, flags } = readPrBlastMap(prBlastMaps[i], i);
    maxBlastScore = Math.max(maxBlastScore, score);

    if (level === "CRITICAL") {
      blockers.push(`CRITICAL PR blast radius at prBlastMaps[${i}] (score ${score}).`);
    } else if (level === "HIGH") {
      highCount += 1;
    } else if (level === "MEDIUM") {
      mediumCount += 1;
    }

    if (flags.touchesMigration) hasMigration = true;
    if (flags.touchesPermissions) hasPermissions = true;
  }

  if (highCount > 1) {
    blockers.push(`Multiple HIGH risk items (${highCount}) queued in a single release.`);
  }

  let overallReadiness = "READY";
  if (blockers.length > 0) {
    overallReadiness = "BLOCKED";
  } else if (highCount === 1 || mediumCount > 0) {
    overallReadiness = "CAUTION";
  }

  const rollbackGates = [
    "Verify previous stable artifact tag is pinned and ready for instant redeploy.",
  ];
  if (hasMigration) {
    rollbackGates.push("Confirm database backup/snapshot and backward-compatible down-migration.");
  }
  if (hasPermissions) {
    rollbackGates.push("Confirm auth/permission policy snapshot can be reverted without session invalidation.");
  }
  if (overallReadiness !== "READY") {
    rollbackGates.push("Enable feature-flag kill-switch and hold 10% canary for 15 minutes before 100% rollout.");
  }

  const canaryMetrics = [
    { metric: "http_5xx_error_rate", threshold: "< 0.5%", window: "15m" },
    { metric: "p95_latency_ms", threshold: "delta <= +15%", window: "15m" },
  ];
  if (hasPermissions) {
    canaryMetrics.push({ metric: "auth_401_403_spike", threshold: "delta <= +2%", window: "15m" });
  }
  if (hasMigration) {
    canaryMetrics.push({ metric: "db_query_error_and_lock_wait", threshold: "0 migration errors", window: "15m" });
  }

  return {
    releaseTag,
    overallReadiness,
    blockers,
    rollbackGates,
    canaryMetrics,
    summary: {
      totalIssues: issueAnalyses.length,
      totalPrs: prBlastMaps.length,
      maxRiskScore,
      maxBlastScore,
      blockerCount: blockers.length,
    },
  };
}
