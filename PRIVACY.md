# ReleasePulse MCP — Privacy Policy

_Last updated: 2026-12-01_

ReleasePulse MCP is an open-source Atlassian Forge app (Rovo MCP tools + Rovo agent) built for the Codegeist 2026 hackathon. This policy explains what data the app handles.

## Data we process

- **In-product data only.** The app's tools (`analyze-issue-risk`, `map-pr-blast-radius`, `build-release-checklist`) read Jira issue and development metadata through the Forge platform **inside your own Atlassian site**, solely to compute the answers you ask for in the Rovo conversation where the tool was invoked.
- **No personal data storage.** The app does not copy, export, or persist personal data (including Atlassian account IDs) to any system outside your Atlassian site. Computation results are returned to the invoking conversation and are not retained by the app.
- **No third-party sharing.** The app does not sell, share, or transmit user data to third parties. It makes no egress calls to non-Atlassian services beyond the GitHub API endpoints declared in the app manifest for pull-request metadata you explicitly reference.
- **App logs.** Standard Forge operational logs (invocation errors, latency) are used by the vendor solely to troubleshoot app issues. You can disable the vendor's log access, or view and download the logs, from admin.atlassian.com, as described on the app's installation page.

## Your choices

- You may uninstall the app at any time from your site's Connected apps settings; uninstalling removes all app access immediately.
- Questions or privacy requests: open an issue at https://github.com/dustinliang666-blip/releasepulse-mcp/issues or email dustinliang666@gmail.com.

## Changes

Any change to this policy will be committed to the public repository with an updated date above.
