function freezeDeep(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  for (const key of Object.keys(value)) {
    freezeDeep(value[key]);
  }
  return Object.freeze(value);
}

export function encodeIssueRiskArguments(issueInput) {
  const args = {
    issueKey: issueInput.issueKey,
    summary: issueInput.summary,
    description: issueInput.description,
    priority: issueInput.priority,
    labels: JSON.stringify(issueInput.labels ?? []),
    linkedPrCount: issueInput.linkedPrCount ?? 0,
    dependencyCount: issueInput.dependencyCount ?? 0,
    criticalModules: JSON.stringify(issueInput.criticalModules ?? []),
  };
  return args;
}

export function encodePrBlastArguments(prInput) {
  const args = {
    changedFiles: JSON.stringify(prInput.changedFiles ?? []),
  };
  if (prInput.testCoveragePct !== undefined && prInput.testCoveragePct !== null) {
    args.testCoveragePct = prInput.testCoveragePct;
  }
  if (prInput.serviceBoundaries !== undefined && prInput.serviceBoundaries !== null) {
    args.serviceBoundaries = JSON.stringify(prInput.serviceBoundaries);
  }
  return args;
}

function defineScenario({
  id,
  title,
  badge,
  expectedReadiness,
  expectedIssueLevel,
  expectedBlastLevel,
  summary,
  releaseTag,
  issueInput,
  batchIssueInput,
  prInput,
}) {
  return freezeDeep({
    id,
    title,
    badge,
    expectedReadiness,
    expectedIssueLevel,
    expectedBlastLevel,
    summary,
    releaseTag,
    issueInput,
    ...(batchIssueInput && { batchIssueArguments: encodeIssueRiskArguments(batchIssueInput) }),
    prInput,
    mcpArguments: {
      "analyze-issue-risk": encodeIssueRiskArguments(issueInput),
      "map-pr-blast-radius": encodePrBlastArguments(prInput),
    },
  });
}

export const DEMO_SCENARIOS = Object.freeze([
  defineScenario({
    id: "safe-patch",
    title: "Safe UI & Docs Patch",
    badge: "LOW / READY",
    expectedReadiness: "READY",
    expectedIssueLevel: "LOW",
    expectedBlastLevel: "LOW",
    summary:
      "Low-risk tooltip copy refinement and focus-ring polish isolated to the UI layer with 94% diff coverage and zero upstream dependencies.",
    releaseTag: "v2.4.1-patch.1",
    issueInput: {
      issueKey: "REL-104",
      summary: "Refine release notes tooltip copy and keyboard focus outline",
      description:
        "Adjust minor wording in the deployment help popover and improve focus ring contrast on secondary buttons.",
      priority: "Low",
      labels: ["docs", "ui-polish"],
      linkedPrCount: 1,
      dependencyCount: 0,
      criticalModules: [],
    },
    prInput: {
      changedFiles: [
        "ui/components/ReleaseTooltip.jsx",
        "ui/styles/tooltip.css",
      ],
      testCoveragePct: 94,
    },
  }),
  defineScenario({
    id: "high-risk-migration",
    title: "Schema Migration + Multi-Service PR",
    badge: "HIGH / CAUTION",
    expectedReadiness: "CAUTION",
    expectedIssueLevel: "HIGH",
    expectedBlastLevel: "MEDIUM",
    summary:
      "Backward-compatible database schema migration touching both database and API services with 84% test coverage; requires snapshot verification and canary rollout.",
    releaseTag: "v2.4.2-rc1",
    batchIssueInput: {
      issueKey: "REL-413",
      summary: "Backfill archived reporting partitions",
      description: "Backfill historical audit partitions before enabling the new reporting view.",
      priority: "Medium",
      labels: ["migration", "database"],
      linkedPrCount: 1,
      dependencyCount: 1,
      criticalModules: ["database"],
    },
    issueInput: {
      issueKey: "REL-412",
      summary: "Add composite audit index schema migration for reporting API",
      description:
        "Introduces an expand-and-contract schema migration on the audit events table and updates the reporting query endpoint to leverage the new index.",
      priority: "Medium",
      labels: ["migration", "database"],
      linkedPrCount: 1,
      dependencyCount: 1,
      criticalModules: ["database"],
    },
    prInput: {
      changedFiles: [
        "migrations/20261125_add_audit_index.sql",
        "api/controllers/auditReportController.js",
      ],
      testCoveragePct: 84,
    },
  }),
  defineScenario({
    id: "blocked-auth-release",
    title: "Blocked Auth, Permissions & Billing Hotfix",
    badge: "CRITICAL / BLOCKED",
    expectedReadiness: "BLOCKED",
    expectedIssueLevel: "CRITICAL",
    expectedBlastLevel: "CRITICAL",
    summary:
      "Emergency auth/RBAC and billing entitlement hotfix following a production revert, touching core gateway, SQL backfill, and permission policies at 42% diff coverage.",
    releaseTag: "v2.5.0-rc1",
    issueInput: {
      issueKey: "SEC-884",
      summary: "Hotfix auth token permissions and billing entitlement revert after prod incident",
      description:
        "Emergency rollback and breaking permission scope rewrite following a prior revert on billing checkout authorization.",
      priority: "Critical",
      labels: ["security", "auth", "revert", "hotfix"],
      linkedPrCount: 3,
      dependencyCount: 2,
      criticalModules: ["auth", "billing"],
    },
    prInput: {
      changedFiles: [
        "api/gateway/tokenValidator.js",
        "src/auth/rbac/policy.js",
        "billing/checkout/entitlements.js",
        "migrations/20261125_backfill_scopes.sql",
      ],
      testCoveragePct: 42,
    },
  }),
]);

export function getScenarioById(id) {
  return DEMO_SCENARIOS.find((scenario) => scenario.id === id);
}
