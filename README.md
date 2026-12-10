# IB1 Jira Tickets

Turns IB1 commissioning specifications (raw XML) into Jira tickets: an `Electronic Control Unit` ticket per ECU, and a child ticket per block whose description carries the block's steps (optionally a sub-task per step). The home page previews the tickets for an IB1 file, and the local Jira app (or `npm run jira:sync`) writes them to Jira and keeps them up to date when new IB1 versions arrive.

**New to the tool?** Start with the [user guide](docs/user-guide.md): one-time setup, the step-by-step
workflow with screenshots, troubleshooting, and a 10-minute demo script for your team. A five-page
team handout with the same steps is available as [PDF](docs/IB1-Jira-Tickets-Team-Instructions.pdf)
and editable [Word](docs/IB1-Jira-Tickets-Team-Instructions.docx) files.

A secondary page, `Compare IB1 versions` (`#/compare`), compares two IB1 specification versions side by side, with added, removed, and changed records highlighted in place. It reads generated HTML reports as well as XML.

## Who This Is For

Factory software integration: get IB1 commissioning content into Jira (project `PRDFSI`) without retyping it, and keep the tickets current when a new IB1 version arrives. Tickets follow the hierarchy: Vehicle/Traveller → `Electronic Control Unit` → `Commissioning Step` block (steps in the description; `Workaround` step sub-tasks only in Block + steps mode).

The public web page reads files locally in the browser; they are not uploaded to a server.
The optional local OAuth app can send the selected XML to its loopback backend for live Jira comparison.
Jira writes use your own API token and reviewed approvals: either the integrated
local browser workflow below or `npm run jira:sync`.

## PH Team: Load, Compare, Review, Apply

No OAuth approval is needed for this personal local workflow. Each PH user uses
their **own** Jira account and permissions; never share an account-backed server
or credentials. One-time setup on each computer (needs Node.js 22.18+ and Git):

```bash
git clone https://github.com/josephbrooks-scout/IB1-JIRA-SYNC.git
```

Then double-click **Start IB1 Jira Tickets.command** (macOS) or
**Start IB1 Jira Tickets.cmd** (Windows) in the `IB1-JIRA-SYNC` folder. On first
run it installs dependencies, asks for your Jira email and API token (input is
masked), verifies them with Jira, and saves them only in the ignored `.env`. On
every run it pulls updates (`git pull --ff-only`), reinstalls if
`package-lock.json` changed, asks again only if the token stopped working, then
runs `npm run jira:local:write -- --open`. `npm run setup` runs the same guided
setup from a terminal. Do not enter secrets in chat or the website. The manual
equivalent, each time you use the tool:

```bash
npm run jira:local:write
```

Open <http://localhost:5184>. This command builds and starts the loopback-only
app with reviewed writes explicitly enabled.

1. **Load XML** and verify the displayed IB1 name, version, document ID and ECU
   diagnostic address. Normal and **Base / BBR** block counts are shown.
   `standardIBNB="true"` identifies BBR; the badge is blue, but classification
   uses XML data, not color. BBR retains the existing `standard-block` Jira label
   and the same issue hierarchy as normal blocks.
2. **Select the matching live ECU** under Traveller PRDFSI-35. Diagnostic-address
   candidates are suggestions, not an automatic destination. An explicit ECU
   address in the Jira summary that disagrees with the XML is rejected.
3. **Compare live Jira**. The backend reads existing blocks and nested steps.
   If relevant tickets already exist without sync identities, enable **Offer to
   link existing tickets** and compare again. Only unambiguous matches with the
   correct name, issue type and parent can be linked; unresolved duplicates stay
   held. Linking preserves current content unless you explicitly choose a merge.
4. **Review every change**: use incoming, keep/skip, or merge and edit. Check off
   each decision. Skipping a new block also requires skipping its proposed steps.
   Held changes and file-level blockers cannot be bypassed.
5. **Confirm the ECU and Apply**. Only checked decisions are written. New
   `Commissioning Step` blocks go under the selected `Electronic Control Unit`
   (in Block + steps mode, `Workaround` step sub-tasks go under their blocks). Accepting a
   removal marks a ticket not relevant (or labels it if the transition is
   unavailable); it never deletes it.
6. Select **Compare Jira again** to verify Jira. Apply re-reads Jira before writing and
   rejects changed snapshots, expired reviews and reused approvals. Reviews
   expire after one hour and disappear on server restart. Jira writes are not
   transactional: partial failures are reported with issue keys, and require a
   fresh comparison, not replaying the old review.

Browser Apply supports the Block only (default) and Block + steps PRDFSI hierarchies and existing
ECUs. Creating a missing ECU remains an explicit CLI operation. XML without
stable element IDs or a version is blocked from browser Apply.
Generated HTML remains supported on **Compare IB1 versions**, but not for Jira
ticket creation: validate an authorized representative report and its identifiers
before enabling HTML writes. No guessed identities or color-only matches are
used to modify Jira.

`npm run jira:local:token` remains read only, as does the OAuth prototype.
The public GitHub Pages website remains a local document preview/comparison tool,
not a shared Jira backend. Stop the local server to disconnect.

## Sharing With Teammates

Preview/review website:
<https://josephbrooks-scout.github.io/IB1-JIRA-SYNC/>.
The website and source repository are publicly accessible.
It contains only the built application, not credentials, sample source documents, or Jira review reports.
Uploaded files are processed in the visitor's browser. The hosted website never asks for or stores Jira tokens.

Anyone can use the hosted XML preview and comparison without Jira credentials.
For the integrated browser workflow without OAuth, use [PH team setup](#ph-team-load-compare-review-apply).
For live read-only comparison without API tokens or report imports, use the [local OAuth app](#local-oauth-prototype-read-only).
For the CLI workflow, including Jira writes, each teammate uses their own Jira email and API token:

```bash
git clone https://github.com/josephbrooks-scout/IB1-JIRA-SYNC.git
cd IB1-JIRA-SYNC
npm ci
cp .env.example .env
```

Repository access and Node.js 22.18 or newer are required. Edit the new `.env` locally:
set `JIRA_BASE_URL` to your Jira site, `JIRA_EMAIL` to your own account email,
and `JIRA_API_TOKEN` to a token created by that account.
Do not use another person's credentials. Jira permissions still control what each account can read or change.
No shared token, GitHub Actions Jira secret, or `VITE_` credential is needed.
`.env` is ignored by Git and is not loaded by Vite; the CLI loads it locally.
Environment variables already set in your shell take precedence over `.env`.

```bash
# On your own computer: read Jira and generate a review report; no Jira writes
npm run jira:sync -- path/to/IB1.xml --parent PRDFSI-150 --report review.json
```

Open the hosted website's **Review changes** page, load your local `review.json`,
review every item, and export approvals. Then, on the same computer:

```bash
npm run jira:sync -- path/to/IB1.xml --parent PRDFSI-150 --apply --approval-file path/to/ib1-jira-approvals.json
```

Use the same planning options for the report and apply commands. Keep reports and approvals private:
they can contain document and Jira content. If no required credentials are configured, the CLI stops
with an explicit missing-credentials error before contacting Jira. A static GitHub Pages site
does not provide direct Jira login or sync; those operations remain local to each user.

### Offline Jira CSV Comparison

On the ticket preview page, expand **Compare with a Jira CSV export (offline)**.
Import authorized **CSV (all fields)** exports with Issue key, Issue id, Summary,
Description, Issue Type, Status, and Parent key columns. Repeated Labels columns
are supported. The files are processed only in your browser and must not be
committed to the public repository.

Start with `key = PRDFSI-35 OR parent = PRDFSI-35 ORDER BY key`. This exports
only the root and its direct children, not the whole hierarchy. The importer
generates the next-level JQL from the imported parent keys. Export those search
results and add the CSV; repeat to collect blocks and steps. Conflicting duplicate
records are rejected rather than overwritten; clear the snapshot before loading
a fresh capture. Permissions and export limits can still conceal issues.

Load an IB1 XML and manually select the corresponding exported ECU to see
snapshot versus proposed descriptions. Search snapshot ECUs by Jira key, name,
or diagnostic identifier in the summary; all search terms must match, ignoring
case. Filtering retains the current selection even when it is outside the results.
Stable IB1 sync-key description footers
are used only within the expected parent; summary/type matches are unverified
candidates. CSV lacks issue sync properties, and description formatting may
differ from generated wiki markup. This view does not compare the ECU description
or classify additions/removals: unmatched rows mean **coverage unknown**.
The load timestamp is not an authenticated export capture time.

Offline results are not live Jira review reports and cannot export approvals for
the sync CLI. Re-read Jira and complete the normal approval workflow before any
live changes. No OAuth or API token is needed for offline comparison.

#### Private Local Default Baseline

The local development server and local OAuth prototype can automatically load
`jira-baseline.local.json` from the repository root. This ignored file is never
imported into the application bundle or copied to `dist/`. It contains version,
snapshotDate (`YYYY-MM-DD`), coverage notes, and minimized comparison issue
records; no separate assignee, reporter, or account columns are retained.
The interface prominently displays the baseline version, user-supplied snapshot
date, and coverage. CSV imports supplement it without changing its version/date;
**Reset to baseline** removes those overlays.

Baseline data is served only to loopback requests with a local host and
same-origin checks. Network visitors and the public Pages build do not receive
it. Vite also denies direct access to the private JSON file. The server rereads
the file on each request; reload the page after deliberately replacing a baseline.
Never put this file in `public/`, source control, or shared static hosting.
Teammates on other computers still need their own authorized local baseline or
CSV export. `npm run serve` is a static preview, not a private baseline server;
use `npm run dev` or the local OAuth prototype instead.

### Website Deployment

The [Pages workflow](.github/workflows/pages.yml) validates pull requests and `main`
on Node.js 22.18 and 24, including production Chromium browser tests, and uploads only `dist/`
to GitHub Pages. Enable **Settings → Pages → Source: GitHub Actions** on GitHub.
It requires no Jira credentials or repository secrets. Every push to `main` redeploys the site.
Pages is enabled using GitHub Actions for this public repository. Private repository
Pages availability depends on the GitHub account plan.

### Team Handover and Release Checklist

The supported team setup is the public preview website plus a **personal local
Jira app on each teammate's computer**. The public website cannot write to Jira.
Do not host the local token server centrally or share its `.env`.

Before handing over a release:

- Share the [user guide](docs/user-guide.md) and the team handout
  ([PDF](docs/IB1-Jira-Tickets-Team-Instructions.pdf) /
  [Word](docs/IB1-Jira-Tickets-Team-Instructions.docx)) with the team and walk
  through the guide's demo script. Their screenshots use only synthetic sample data.
  When the workflow or UI changes, update the Word handout and export the PDF again.
- Commit and publish the reviewed changes. Uncommitted changes on one computer
  are not available to teammates and are not deployed to Pages.
- Run the [development checks](#development-checks) from a clean `npm ci`
  installation. Wait for both Node.js CI jobs and the Pages deployment to pass.
  Record the released Git commit so teammates can confirm they use the same code.
- Have another teammate follow [PH team setup](#ph-team-load-compare-review-apply)
  from a fresh clone using their own account. Verify access to PRDFSI-35 and the
  intended ECU; your account's success does not prove their permissions.
- Open the deployed website, load `tests/fixtures/ib1-jira-sample.xml`, and verify
  ten planned tickets. On **Compare IB1 versions**, load `samples/baseline.xml`
  and `samples/new-version.xml` and verify additions and changes.
- On the teammate's computer, run `npm run jira:local:write`, load an authorized
  representative XML, select the correct ECU, and compare. Confirm normal and
  BBR blocks, nested steps, document/version identity, and existing-ticket links.
- Before relying on live writes, obtain explicit approval for a disposable test
  ECU and the proposed changes. Apply a small reviewed creation/update/removal
  sequence there and compare again. Automated mocks do **not** prove the live
  project's create/edit permissions, required fields, parent rules, or workflow
  transitions. Do not use production tickets as a test destination.
- Assign a backup maintainer with repository, Actions and Pages access. Confirm
  who can resolve Jira permission/workflow problems and how teammates reach them.
  Do not make availability depend on one person's laptop or credentials.

For updates, stop the local server with `Ctrl+C`, keep your ignored `.env`
private, run `git pull --ff-only` and `npm ci`, then restart with
`npm run jira:local:write`. If Git reports local changes, stop and resolve them
with the maintainer; do not discard them blindly.

#### Recovery Without the Original Maintainer

| Symptom | Action |
| --- | --- |
| `EADDRINUSE` / port 5184 already in use | Check the terminal already running the app; do not start a second copy or stop an unfamiliar process. Use `Ctrl+C` in the known server terminal before restarting. |
| Jira 401 / 403 | Check your own token, expiry, site and permissions. Edit `.env` locally and restart. Never borrow another user's credentials. |
| Review expired, reused, or Jira changed | Compare again and review the new snapshot. Old approvals cannot be replayed. |
| Apply reports a partial failure or the connection is lost | Some writes may already exist. Preserve the displayed issue keys/error locally, refresh and compare Jira again before any retry. Do not delete/recreate tickets or replay approvals. There is no transactional rollback. |
| Wrong ECU, missing IDs/version, duplicate tickets, or held actions | Stop Apply; resolve the source/destination or Jira mapping. Do not bypass blockers to make the button work. |
| Pages is unavailable or stale | Check the release's Actions run and Pages deployment with the backup maintainer. A teammate can still run their local build; the public site is not its backend. |

Jira HTTP attempts time out after 30 seconds; rate-limited/read requests can retry.
An interrupted write has an unknown outcome until Jira is read again. A repeated
pagination token or incomplete search page fails explicitly rather than returning
a partial hierarchy.

### Personal Local Token Connection (Read Only)

To use the browser app solely with your own existing Jira API token, without
Atlassian sign-in, keep `JIRA_BASE_URL`, `JIRA_EMAIL`, and `JIRA_API_TOKEN` in
your ignored `.env` file. This mode is restricted to `https://scoutmotors.atlassian.net`
and accessible ECUs under PRDFSI-35.

```bash
npm run build
npm run jira:local:token
```

Open <http://localhost:5184>. The app automatically reads accessible ECUs using
the configured account. Upload XML, select the matching **Live Jira ECU**, and
select **Compare XML with live Jira**. No browser login, OAuth app setup, CSV
export, or report import is required. Credentials stay server-side; the browser
is not given the token or account email. Invalid or expired credentials produce
an explicit error. Update `.env` locally and restart the server to change them.

This is a **personal, loopback-only connection**, not a shared account service.
Anyone able to access this local server can read Jira content as the configured
account. Do not expose it on the network or deploy it for teammates. Stop the
server to disconnect; there is no OAuth/browser logout in this mode. The token
remains in your local `.env` until you remove it, and stopping does not revoke it
in Atlassian. Draft review choices are available in the browser, but no Jira
write endpoints or live approval exports are enabled.

The OAuth alternative below remains available using `npm run jira:local`;
the authentication mode is explicitly selected at startup and never silently
falls back to the other credentials.

### Local OAuth Prototype (Read Only)

This is a local read-only comparison app, not a deployed backend for GitHub Pages.
It reads PRDFSI-35 and its descendant issues using the signed-in user's Jira
permissions, compares an IB1 XML against a selected existing ECU, and displays the
proposed changes in the app. No Jira CSV exports or review-report imports are needed.
It exposes no Jira write endpoints or live approval exports; existing CLI review and
approval requirements remain unchanged.

1. In the Atlassian developer console, create one OAuth 2.0 integration for the tool.
   Under **Permissions → Jira API → Classic scopes**, enable only `read:jira-work`.
2. Under **Authorization**, configure OAuth 2.0 (3LO) with this exact callback:
   `http://localhost:5184/auth/callback`. Do not use the GitHub Pages URL as the callback.
3. Copy `.env.oauth.example` to `.env.oauth.local`. In a local editor, fill in
   the client ID and client secret from the app's settings. Never paste the secret
   into chat, commit it, put it in a `VITE_` variable, or send it to the browser.
   This file is ignored by Git and Vite does not load it.
4. Run `npm run build`, then `npm run jira:local` from the repository directory.
5. Open <http://localhost:5184>, select **Connect Jira**, and authorize access
   to `scoutmotors.atlassian.net`. Accessible ECUs load automatically on return;
   **Refresh ECU list** rereads the hierarchy.
6. Load the IB1 XML, select its corresponding **Live Jira ECU**, and select
   **Compare XML with live Jira**. Only accessible `Electronic Control Unit`
   issues under PRDFSI-35 are accepted, and the project must be PRDFSI.
7. Inspect proposed additions, changes, version refreshes, and removals beside
   current Jira content. Unchanged tickets are counted separately. Sync safety
   blockers and possible duplicates remain visible; no changes are applied.
8. Use the decision cards above the descriptions to choose **Use incoming data**,
   **Keep original data**, or **Merge and edit** (new tickets offer **Skip new ticket**).
   Check **I reviewed this change and confirm my decision** to track review progress,
   then use **Next unreviewed** to continue. Held actions retain their restricted choices.
   Merges need both a nonempty summary and description before check-off.

The XML and planning options are sent only to the loopback backend when you
select Compare. They are parsed in memory, not saved or uploaded to Jira.
Comparison requests are limited to 5 MiB including JSON encoding; malformed XML
and DTD/entity declarations are rejected. The backend builds its own plan rather
than trusting browser-supplied ticket descriptions. Changing the XML, destination,
or planning settings hides the previous comparison; refreshing or disconnecting
clears it. Every comparison rereads Jira. Hidden issues cannot be compared, and
the results are not a guarantee of complete project coverage.

Live comparisons support session-only draft decisions, not executable approvals:
there is no approval-file download or Apply button. Review choices, edits, and
check-offs are cleared when the comparison is refreshed, the XML/destination/settings
change, the user disconnects, or the page reloads. Changing a decision or merge text
requires checking it off again. The progress count does not bypass blockers or
parent dependencies. To write, regenerate a CLI report and
complete the existing approval workflow. OAuth write permissions and integrated
browser apply remain a separate future milestone.

The server binds only to `127.0.0.1`. Use `localhost`, not a network IP or
`127.0.0.1`, in the browser so cookies, host validation, and callback URLs match.
Tokens are stored only in server memory, never browser storage or logs. Sessions
expire after at most one hour; sign in again when expired. There are no refresh
tokens in this prototype. **Disconnect** clears the local session; it does not
revoke the app's grant in Atlassian. Restarting the process also clears sessions.
To revoke the grant, use your Atlassian account's connected-app settings.

Hierarchy searches include pagination and follow parent relationships. Issues
hidden by Jira permissions cannot be shown; issue links and other relationships
are not treated as parent-child relationships. More than 5,000 issues causes an
explicit error rather than returning an incomplete hierarchy.

For teammate access, IT still needs to approve backend hosting, token/session
storage, and OAuth app distribution. Do not expose this development server on the
network or reuse its HTTP-only local cookie configuration for production.

## Requirements

- Node.js 22.18 or newer (the command-line tools run TypeScript directly)
- npm, included with Node.js

Check your versions:

```bash
node --version
npm --version
```

## First-Time Setup

From this folder:

```bash
npm install
npm run start
```

Open the URL printed by Vite. It is usually:

```text
http://localhost:5173/
```

The home page is the Jira ticket preview. For writing to Jira from the browser, follow [PH team setup](#ph-team-load-compare-review-apply); the [Jira Sync](#jira-sync-writes-to-jira) CLI is also available.

## Jira Ticket Preview (Dry Run)

The home page turns one IB1 XML into the Jira tickets it would create: an `Electronic Control Unit` parent, and one `Commissioning Step` child per block with the block's steps in its description. Previewing sends nothing to Jira; you review the plan and can export it. The local OAuth app additionally supports live read-only comparison. Use the [local reviewed browser workflow](#ph-team-load-compare-review-apply) or `npm run jira:sync` (below) to write to Jira.

- Load the IB1 `.xml`. HTML reports remain supported for document comparison, but ticket creation requires XML until representative report identifiers are validated.
- On the public site, follow **Load document → Preview tickets → Review changes**. The first two stages only preview the XML; the review stage requires a separate Jira dry-run report. In the local OAuth app, the third step is **Compare live Jira**, which reads Jira directly without importing a report; **Review a CLI report instead** keeps the existing file-based workflow available.
- Enter an `Existing ECU ticket (optional)` (for example `PRDFSI-150`) to attach the children to it; leave it blank to plan a new ECU ticket. Expand `Find this ECU in Jira` on the ECU card to see its lookup query.
- Expand **Advanced settings** to change the project, issue types, labels, or ticket structure. `Block only` is the default: one block ticket with step details in its description. `Block + steps` adds a `Workaround` sub-task per step; `Step only` creates flat step tickets under the ECU (CLI only).
- Expand **Download ticket plan** for `Export Jira CSV` (for the Jira Cloud CSV importer) or `Export JSON` (the full plan). For IB1 files that cover several ECUs, `Export manual review sheet` lists the steps for the other ECUs, which are not turned into tickets.

The interface uses the supplied Scout brand reference: Harvest Orange (`#FF5432`), Chalk (`#FAF9F5`), and Moonstone (`#131F26`). System sans-serif and monospace fonts are used until licensed Scout font files and a standalone wordmark asset are supplied; no Scout logo is recreated from the reference image. Added, changed, and removed items use distinct text labels and semantic colors as well as filter counts.

The same plan is available from the command line (needs Node.js 22.18 or newer, which runs TypeScript directly):

```bash
npm run jira:plan -- path/to/IB1_0044_EPS.xml --parent PRDFSI-150
npm run jira:plan -- path/to/IB1_0044_EPS.xml --parent PRDFSI-150 --label Mule --label VFF --format csv --out eps.csv
npm run jira:plan -- path/to/IB1_81xx_Radarbelt.xml --format review --out radar-manual-review.csv
npm run jira:plan -- --help
```

How IB1 content maps to tickets is described in [docs/jira-ticket-mapping.md](docs/jira-ticket-mapping.md).

## Jira Sync (Writes To Jira)

`npm run jira:sync` compares an IB1 plan with Jira Cloud through the REST API. It is a **dry run by default**. Every proposed create, update, removal, or version refresh must be reviewed and checked off in the browser before the CLI will write anything.

One-time setup:

1. Create your own API token at <https://id.atlassian.com/manage-profile/security/api-tokens>. Do not share account credentials.
2. Copy `.env.example` to `.env` and fill in `JIRA_BASE_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN`. The defaults use `Commissioning Step` for block tickets and `Workaround` for step sub-tasks; both issue types must be available in the Jira project. `.env` is git-ignored; never commit it.

```bash
# Generate a Jira comparison report (writes nothing to Jira)
npm run jira:sync -- path/to/IB1_0044_EPS.xml --parent PRDFSI-150 --report review.json
# Open http://localhost:5173/#/review, upload review.json, choose accept/keep/merge,
# check off every proposed change, then export ib1-jira-approvals.json.
# Apply only the reviewed decisions; stale Jira/source snapshots are rejected.
npm run jira:sync -- path/to/IB1_0044_EPS.xml --parent PRDFSI-150 --apply --approval-file ib1-jira-approvals.json
# A whole folder of IB1 files; each ECU ticket is found by its Diag Address
npm run jira:sync -- path/to/inbox --report review.json
npm run jira:sync -- --help
```

For each action, choose to accept the incoming change, keep the current Jira content, or manually edit a merged summary/description when available. Additions must be explicitly approved; removals must be explicitly approved to move the ticket to Not Relevant. The approval file is bound to the exact Jira/source review; rerun the dry run and review again if either changes. Direct `--apply` without a matching approval file is blocked.

The **Added / Changed / Removed** filters only change which actions are displayed; they do not approve or exclude changes. Review progress and approval export still cover every proposed change across all files, including actions hidden by a filter. Snapshot details are available in an expandable panel.

The browser review compares the proposed IB1 content with the current Jira content. Git branch baselines and conflict checks are not yet integrated. Exit code `2` means a plan is blocked or review is incomplete. The rules are in [docs/jira-ticket-mapping.md](docs/jira-ticket-mapping.md#sync-rules).

## Compare IB1 Versions (Secondary Page)

`Compare IB1 versions` (link at the top right, or `http://localhost:5173/#/compare`) shows two IB1 specification versions side by side with added, removed, and changed records highlighted in place. Drop the old document as `Baseline spec` and the new one as `New version`.

### Supported Inputs

The comparison supports both IB1 source XML and generated IB1 HTML reports:

- XML files with an `IB-1` root element, usually ending in `.xml`.
- Generated IB1 HTML reports, usually ending in `.html` or `.htm`.

You can compare any supported pairing:

- XML against XML keeps the richest XML-level comparison, including REST request payload records.
- HTML against HTML keeps the generated report layout and compares the records visible in the report.
- XML against HTML uses a mixed-format comparison mode. In that mode, the app normalizes both files into shared IB1 records and compares only the facts both formats expose. XML-only details that do not exist in the generated HTML report are omitted from the mixed comparison instead of being reported as false removals.

More detail is available in [docs/comparison-behavior.md](docs/comparison-behavior.md).

### Demo Files

Two small XML demo files are included to confirm the page works before using real specifications:

```text
samples/baseline.xml
samples/new-version.xml
```

Open `Compare IB1 versions` (top right) and load those two files. You should see side-by-side documents with changed metadata, a changed block, a changed REST request, and an added objective highlighted.

### Controls

- `Search changes` filters by title, path, field names, and changed values.
- `All record types` filters to blocks, steps, REST requests, metadata, and other record groups.
- `All`, `Changed`, `Added`, and `Removed` focus the review list.
- Selecting a change scrolls the side-by-side document panes to the highlighted record when it exists in that document.
- `Export report` downloads a JSON summary of the current comparison.

The report includes the detected source format for each file. When XML and HTML are compared together, the exported JSON also includes `comparisonMode: "mixed"` and an `omittedFromMixedComparison` count for records that only one source format can represent.

## Share On The Office Network

The `start` script already exposes the app on the local network:

```bash
npm run start
```

Vite prints a `Network` URL if the machine allows network access. Colleagues on the same network can open that URL in their browser while the command keeps running.

If macOS asks whether Node.js can accept incoming network connections, allow it for this local demo use case.

## Build A Static Version

For a version that can be hosted on an internal static web server:

```bash
npm run build
```

The generated files are written to:

```text
dist/
```

To check the production build locally:

```bash
npm run serve
```

## Development Checks

Before sharing changes to the tool itself, run:

```bash
npm run lint
npm test
npx playwright install chromium
npm run test:e2e
```

`test:e2e` type-checks and builds the production bundle, then runs Chromium
checks for XML preview, downloads, document comparison, invalid-file recovery,
ECU diagnostic-address matching,
CLI approvals/merge edits, local read-only mode, and reviewed Apply gates.
Browser tests intercept all network requests and use synthetic Jira responses;
they never connect to Jira or use `.env`. Unit/backend tests cover sync planning,
nested writes, stale/expired/replayed approvals and partial failures.
CI installs Chromium and its Linux dependencies automatically.

Run `npm audit` when preparing a release and evaluate tooling separately from
runtime dependencies (`npm audit --omit=dev`). Do not blindly use
`npm audit fix --force`: it can change major versions and break the tool.

## Troubleshooting

- If `npm install` fails, check that Node.js is version 22.18 or newer.
- If the browser page is blank, stop the terminal command with `Ctrl+C`, run `npm install`, then run `npm run start` again.
- If colleagues cannot open the network URL, check the macOS firewall and make sure they are on the same network.
- If an HTML file fails to load, confirm it is a generated IB1 report with section headings and procedure tables.
- If an XML file fails to load, confirm it is valid XML and that the root element is `IB-1`.
