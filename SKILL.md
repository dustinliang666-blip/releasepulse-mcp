# ReleasePulse MCP Skill (`rovo:mcp`)

This skill documents how external MCP-compatible agents (such as Claude Code, Cursor, or Atlassian Rovo) mount and invoke **ReleasePulse MCP** (`releasepulse-mcp`).

## Exposed Read-Only Tools (`actionVerb: GET`)

| Tool | Required arguments | Optional arguments |
| --- | --- | --- |
| `analyze-issue-risk` | `issueKey` (Jira key string) | `summary`, `description`, `priority` (strings), `linkedPrCount`, `dependencyCount` (non-negative safe integers), `labels`, `criticalModules` (JSON strings encoding string arrays) |
| `map-pr-blast-radius` | `changedFiles` (JSON string encoding an array of repository-relative paths) | `testCoveragePct` (number, 0–100), `serviceBoundaries` (JSON string encoding an object whose values are arrays of path prefixes) |
| `build-release-checklist` | None | `releaseTag` (string), `issueAnalyses`, `prBlastMaps` (JSON strings encoding arrays of tool `data` objects) |

Encode each array or object argument once as JSON. Each encoded argument can be at most 256 KiB in UTF-8. Omit optional arguments you do not have.

## The exact three-step pipeline

1. Call `analyze-issue-risk` once per Jira issue in the release.
2. Call `map-pr-blast-radius` once per release pull request.
3. Call `build-release-checklist`, chaining the `data` objects from the successful earlier calls.

## Missing or blank optional Jira fields

Real Jira exports frequently omit optional fields or serialize them as `null`/blank strings. ReleasePulse never rejects an issue over a missing optional field: blank or missing `priority` scores as `Medium`, missing or null `summary`/`description` score as empty text, a blank or missing `releaseTag` reports as `untagged`, and omitted arrays or counts default to empty/zero. Unknown non-blank priority names and wrong scalar types are still validation errors.

## Empty pull requests and path canonicalization

An empty diff (`"changedFiles": "[]"`) is not an error: it returns a deterministic `blastScore` of 0 at level `LOW` plus a `reviewChecklist` note to confirm the PR diff is populated before merge. File paths are canonicalized before scoring — backslashes convert to forward slashes, leading `./` and `/` segments are stripped, and duplicate entries are deduplicated — so `"src/x.js"`, `"./src/x.js"`, and `"/src\\x.js"` count as one file in `fileCount` and cannot inflate the blast score.

For a checklist, take the `data` object from each successful issue or PR response, place the objects in their respective arrays, and encode those arrays. The checklist rejects `{ok, data, meta}` response envelopes. Issue records require a Jira `issueKey` and integer `riskScore`. PR records require an integer `blastScore` and boolean `touchesCorePath`, `touchesMigration`, `touchesPermissions`, and `lowTestCoverage` values under `flags`. Scores range from 0 to 100. Any supplied `riskLevel` or `blastLevel` must match the level derived from the score.

## End-to-end MCP example

Call the tools in this order. Each object below supplies the `params` for an MCP `tools/call` request. The checklist call includes both earlier `data` objects encoded as JSON strings.

```json
[
  {
    "name": "analyze-issue-risk",
    "arguments": {
      "issueKey": "CORE-42",
      "summary": "Auth migration",
      "priority": "High",
      "labels": "[\"migration\"]",
      "linkedPrCount": 1,
      "dependencyCount": 1,
      "criticalModules": "[\"auth\"]"
    }
  },
  {
    "name": "map-pr-blast-radius",
    "arguments": {
      "changedFiles": "[\"migrations/0042_add_roles.sql\",\"auth/policy.js\"]",
      "testCoveragePct": 65.5,
      "serviceBoundaries": "{\"database\":[\"migrations/\"],\"identity\":[\"auth/\"]}"
    }
  },
  {
    "name": "build-release-checklist",
    "arguments": {
      "releaseTag": "v1.2.0",
      "issueAnalyses": "[{\"issueKey\":\"CORE-42\",\"riskScore\":82,\"riskLevel\":\"CRITICAL\",\"drivers\":[\"priority:High\",\"keyword:migration\",\"keyword:auth\",\"linkedPrCount:1\",\"dependencyCount:1\",\"criticalModules:auth\"],\"mitigations\":[\"Require two-reviewer sign-off and staged canary rollout.\",\"Verify backward-compatible schema migration and snapshot before deploy.\",\"Run permission and auth regression suite prior to merge.\",\"Confirm upstream and downstream dependency freeze order.\"]}]",
      "prBlastMaps": "[{\"fileCount\":2,\"subsystems\":[\"database\",\"identity\"],\"blastScore\":79,\"blastLevel\":\"CRITICAL\",\"flags\":{\"touchesCorePath\":false,\"touchesMigration\":true,\"touchesPermissions\":true,\"lowTestCoverage\":true},\"reviewChecklist\":[\"Migration detected: verify expand-and-contract safety and rollback script.\",\"Permission/auth path modified: verify least-privilege scopes and negative tests.\",\"Test coverage (65.5%) is below 70%: add targeted unit/integration tests.\"]}]"
    }
  }
]
```

The checklist returns `BLOCKED` with two critical blockers, migration and permission rollback gates, and four canary metrics.

## Connect an external MCP client

1. After deploying and installing the app, have an Atlassian site admin enable exposure of the Forge app's MCP tools for the site.
2. Add `https://mcp.atlassian.com/forge/<appId-UUID>` as a remote server in your MCP client. Use the registered UUID from the manifest's `app.id`.
3. Complete Atlassian OAuth 2.1 authorization for the site in the client.
4. Use tool discovery (`tools/list`) and verify the three tools above are listed.

Keep credentials out of tool arguments.
