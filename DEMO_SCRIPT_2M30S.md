# ReleasePulse MCP · 2:30 demo script

**Recording setup.** From the app directory, run `node demo/server.js` and open the loopback address it prints (default `http://127.0.0.1:4173`). Keep “Phase 2 · local workbench · synthetic inputs” visible. Have the test summaries ready in a second pane. The scenario cards run automatically when selected. [Workbench server](demo/server.js) · [Scenario inputs](demo/scenarios.js)

| Time | Show | Say |
| --- | --- | --- |
| 0:00–0:20 | Start on **Safe UI & Docs Patch**. Show the two changed paths and the computed READY verdict. | “Would you ship this patch? It changes tooltip copy and a keyboard focus outline. ReleasePulse scores the issue at fifteen and the pull request at twelve. There are no blockers. These are synthetic inputs running through our Forge handler on this machine.” |
| 0:20–0:45 | Select **Schema Migration + Multi-Service PR**. Show the issue and PR panels, then the rollback gates. | “This release adds an audit index and changes the reporting API. The issue scores sixty-five, high. The diff scores forty-two, medium. The gate says caution. The release owner can see what needs attention before rollout, including the database snapshot and backward-compatible migration.” |
| 0:45–1:15 | In the migration preset, turn on **Sprint batch mode**. Show the two issue scores and the blocker. | “The second issue, a reporting backfill, scores fifty-three. Each HIGH issue warrants caution on its own. Queue both and ReleasePulse blocks the batch. The checklist names the exact reason, so the owner can split the release or resolve the risk.” |
| 1:15–1:40 | Click **Build a go/no-go release checklist with rollback gates** in **Rovo Agent Copilot**. Show and copy the brief. | “This conversation starter comes from the Forge manifest. The Workbench replays the same read-only actions locally and produces a Markdown decision brief with both scores, the blocker, rollback gates and canary metrics.” |
| 1:40–2:05 | Show the checklist request in **tools/call Trace**. Open **Runs on Atlassian · MCP Config** and show the manifest evidence and template. | “The trace shows both issue analyses going into the checklist. The manifest declares no external permissions or Forge remotes. The inspector also gives you a client template for the registered Atlassian MCP endpoint.” |
| 2:05–2:30 | Show the full test summary and the two source coverage rows. End on “Phase 3 pending · Forge registration, deployment and live discovery”. | “All sixty-two source checkout tests pass. The focused thirty-six cover every line, branch and function in the handler and risk engine — including blank Jira fields, empty pull requests and duplicate diff paths. Forge registration, deployment, installation and live OAuth discovery are next.” |

**Recording evidence.** Run `node --test` in the source checkout for **62/62** passing tests. The standalone publish bundle runs the shipped Workbench and Phase 1 suites. Then run `node --experimental-test-coverage --test test/riskEngine.test.js test/demoServer.test.js test/publishBundle.test.js` and frame the **100%** line, branch and function coverage rows for `src/index.js` and `src/riskEngine.js`. [Workbench tests](test/demoServer.test.js) · [Contract tests](test/riskEngine.test.js)

**Automated gallery & subtitle sync.** From the source checkout, the offline demo renderer captures 7 `1280×720` gallery frames directly from the live loopback Workbench—covering Safe Patch (`READY`), Schema Migration (`CAUTION`), Blocked Hotfix (`BLOCKED`), Sprint Batch Mode (`REL-412` + `REL-413` → `BLOCKED`), Rovo Agent Copilot Markdown brief, Sprint Batch `tools/call` Trace (`REL-412` + `REL-413`), and Runs on Atlassian · MCP Config (`/api/health` manifest evidence: `permissions.external: absent`, `Forge remotes: 0`)—sequences both the Sprint Batch `tools/call` Trace and MCP Config frames in the 1:40–2:05 scene, and pads every narrated segment to its planned duration (`apad=whole_dur`, never `-shortest`) before asserting every SRT cue end timestamp stays strictly within the encoded MP4 duration (`<= 150.0s`).

**Pending Phase 3 placeholders (do not replace until verified):**
- Registered Forge App ID: `[TBD_FORGE_APP_ID]` (source `manifest.yml` retains the all-zero placeholder ARI until `forge register`).
- Public demo video URL: `[TBD_DEMO_VIDEO_URL]` (publish after final media review).
- Public mirror repository URL: `[TBD_PUBLIC_REPO_URL]` (verify against the 14-file publish bundle manifest).

## Local replay

For the separate Phase 1 example, expect `CORE-42` to score 82, its PR to score 79 and `v1.2.0` to be BLOCKED. From the directory containing [the manifest](manifest.yml), start `node`. Paste the import and helper first, then each action call through its `console.log` in order. The calls use the Forge handler locally. The file paths below are synthetic PR inputs. [Example inputs](SKILL.md#end-to-end-mcp-example)

```js
const { run } = await import('./src/index.js');
const call = async (moduleKey, inputs) => {
  const result = await run({ inputs }, { moduleKey });
  if (!result.ok) throw Error(result.error.message);
  return result.data;
};

const issue = await call('analyze-issue-risk', {
  issueKey: 'CORE-42', summary: 'Auth migration', priority: 'High',
  labels: '["migration"]', linkedPrCount: 1, dependencyCount: 1,
  criticalModules: '["auth"]'
});
console.log(issue);

const pr = await call('map-pr-blast-radius', {
  changedFiles: '["migrations/0042_add_roles.sql","auth/policy.js"]',
  serviceBoundaries: '{"database":["migrations/"],"identity":["auth/"]}',
  testCoveragePct: 65.5
});
console.log(pr);

const release = await call('build-release-checklist', {
  releaseTag: 'v1.2.0', issueAnalyses: JSON.stringify([issue]),
  prBlastMaps: JSON.stringify([pr])
});
console.log(release);
```
