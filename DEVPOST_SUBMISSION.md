# ReleasePulse MCP

**Tagline**

Turn Jira issues and a pull request into a release decision your team can explain.

## Inspiration

Two files change before a release. One alters the database schema. The other changes who can get in. The diff is small, but the release owner needs answers from both the database and identity teams. What would block this release? What would we need to roll it back?

## What it does

The Interactive Demo Workbench lets a release owner choose a synthetic change, inspect which files and issue fields drive the decision, and see what to check before shipping. Try the three presets.

| Change | Issue risk | PR blast radius | Release gate |
| --- | --- | --- | --- |
| `REL-104` · UI copy and focus styling | LOW (15) | LOW (12) | READY |
| `REL-412` · audit index and reporting API | HIGH (65) | MEDIUM (42) | CAUTION |
| Sprint batch · `REL-412` + `REL-413` | HIGH (65) + HIGH (53) | MEDIUM (42) | BLOCKED |
| `SEC-884` · auth and billing hotfix | CRITICAL (100) | CRITICAL (100) | BLOCKED |

Use **Sprint batch mode** in the migration preset to queue the second HIGH issue (`REL-413`). Each HIGH issue warrants caution on its own; together they trigger the checklist’s compound-risk blocker (`Multiple HIGH risk items (2)`). Clicking a manifest conversation starter in **Rovo Agent Copilot** replays all three read-only actions locally and produces a copyable Jira / Confluence Markdown decision brief with both issue scores, the blocker, rollback gates, and canary metrics. Opening **Runs on Atlassian · MCP Config** displays the `/api/health` manifest evidence (`permissions.external: absent`, `Forge remotes: 0`) alongside a copyable MCP client configuration template. [Scenario inputs](demo/scenarios.js)

The separate Phase 1 command-line example uses different inputs. Jira issue `CORE-42` describes an auth migration with high priority, one linked PR and one dependency. The issue scores **82/100, CRITICAL**. The two changed paths touch the database and identity services. At the example’s supplied 65.5% PR test coverage, the change scores **79/100, CRITICAL**.

Pass those two results into the checklist for `v1.2.0`. Its decision is **BLOCKED**, with a separate reason for the issue and the PR. A reviewer can now ask two concrete questions. Can we restore the schema from a snapshot? Can we revert the permission policy without invalidating sessions? The checklist also names four canary metrics, including authorization errors and database errors. [Replay the example](SKILL.md#end-to-end-mcp-example)

## How we built it

- **Apps for Software Teams.** The release owner gets the score, the factors behind it, and specific review and rollback steps. The scoring rules are deterministic, so two reviewers can replay the same release decision.
- **Best App with Atlassian MCP.** The Forge manifest declares three read-only GET actions named `analyze-issue-risk`, `map-pr-blast-radius`, and `build-release-checklist` under `rovo:mcp`. They share one JavaScript handler and require no external runtime packages.
- **Best Agents (Rovo).** The manifest binds ReleasePulse Agent to those same actions. Its prompt instructs it to inspect the issue, the PR and the checklist before recommending a decision, then cite the scores, subsystems and blockers. In the local Workbench, clicking a manifest conversation starter replays those tool calls and generates a Markdown decision brief for Jira or Confluence. [Forge manifest](manifest.yml)

- **Runs on Atlassian architecture.** Forge runs the handler in-process with `read:jira-work`, no `permissions.external` and no Forge remotes. The Workbench inspector shows those manifest checks from `/api/health` and provides an MCP configuration template for a registered app. [Forge manifest](manifest.yml)

## What we learned

The handoff between tools matters as much as the score. The checklist accepts the successful tools’ `data` objects inside JSON-encoded arrays. It rejects a response wrapper or a risk label that contradicts the numeric score. That keeps the final decision traceable to the inputs a reviewer can inspect. [Handler](src/index.js) · [Scoring rules](src/riskEngine.js)

## Try it locally

From the app directory, use Node.js 20 or later to run `node demo/server.js`. Open the loopback address it prints (default `http://127.0.0.1:4173`). No account or package installation is required. Select **Schema Migration + Multi-Service PR** (`CAUTION`), enable **Sprint batch mode** to queue `REL-413` (`BLOCKED`), then click **Build a go/no-go release checklist with rollback gates** under **Rovo Agent Copilot** to generate and copy the Markdown release brief. Switch to **Runs on Atlassian · MCP Config** to inspect the `/api/health` manifest evidence (reporting whether `permissions.external` is absent and the declared Forge remote count is `0`), or open **tools/list Schema** and **tools/call Trace** to audit the exact Forge handler payloads. [Workbench server](demo/server.js)

Run both test commands in a second terminal in the app directory.

```sh
node --test
node --experimental-test-coverage --test test/riskEngine.test.js test/demoServer.test.js test/publishBundle.test.js
```

The source checkout passes **62/62** Node tests, including **16** Workbench tests. The standalone publish bundle runs the shipped Workbench and Phase 1 suites. Workbench regression tests check the starter calls and clipboard payloads, the two-issue gate and delayed responses when reviewers change inputs. [Workbench tests](test/demoServer.test.js)

The focused Phase 1 suite passes **36/36**, with zero skipped and **100% line, branch and function coverage** for both `src/index.js` and `src/riskEngine.js`. The expanded edge-case coverage proves blank or missing optional Jira fields score with safe defaults (blank `priority` becomes Medium, missing summary or description become empty text, blank `releaseTag` reports as untagged), empty pull requests return a deterministic LOW blast radius instead of an exception, and duplicate or separator-variant diff paths (`"src/x.js"`, `"./src/x.js"`, `"/src\\x.js"`) are deduplicated so they cannot inflate the blast score. [Contract tests](test/riskEngine.test.js) · [Command-line replay](DEMO_SCRIPT_2M30S.md#local-replay)

## What’s next

Phase 2 is approved for local demonstration. Phase 3, live Forge deployment and discovery, is pending. We still need to register, deploy and install the app on an Atlassian site. A site admin must then enable MCP exposure so we can complete OAuth 2.1 and confirm all three tools through `tools/list`. [Deployment steps](README.md)

**Pending Phase 3 submission placeholders (replace only after verified live steps):**
- Forge App ID: `[TBD_FORGE_APP_ID]`
- Public mirror repository URL: `[TBD_PUBLIC_REPO_URL]`
- Demo video URL: `[TBD_DEMO_VIDEO_URL]`

**Built with** Atlassian Forge manifest modules, Rovo agent actions, MCP tool contracts, JavaScript and Node.js.
