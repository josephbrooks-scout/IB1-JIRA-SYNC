# IB1 Jira Tickets: User Guide

IB1 Jira Tickets turns an IB1 commissioning specification (XML) into Jira tickets in project
PRDFSI. When a new IB1 version arrives, it shows what changed and updates the tickets. Nothing
changes in Jira until you review every change and confirm.

A printable five-page summary of these steps is available as a
[PDF](IB1-Jira-Tickets-Team-Instructions.pdf) or an editable [Word document](IB1-Jira-Tickets-Team-Instructions.docx).

```text
Traveller PRDFSI-35
└── Electronic Control Unit (one per IB1 document / ECU)
    └── Commissioning Step    (one per IB1 block; its steps are listed in the description)
```

## Contents

1. [Choose how to use the tool](#1-choose-how-to-use-the-tool)
2. [One-time setup](#2-one-time-setup)
3. [Start the app](#3-start-the-app)
4. [Create or update tickets from an IB1 XML](#4-create-or-update-tickets-from-an-ib1-xml)
5. [When a new IB1 version arrives](#5-when-a-new-ib1-version-arrives)
6. [Compare two IB1 versions](#6-compare-two-ib1-versions)
7. [Stop, update, and get help](#7-stop-update-and-get-help)
8. [Troubleshooting](#8-troubleshooting)
9. [Presenting the tool to your team](#9-presenting-the-tool-to-your-team)

> **Safety rules**
>
> - Nothing is written to Jira until every change is checked off and you confirm **Apply**.
> - Tickets are never deleted. Removed IB1 content is marked **Not Relevant**.
> - Use your **own** Jira API token. Never share your `.env` file, your token, or your running app.
> - Work on one IB1 document and one ECU at a time.

## 1. Choose how to use the tool

| | Website (preview only) | Local Jira app |
| --- | --- | --- |
| Address | <https://josephbrooks-scout.github.io/IB1-JIRA-SYNC/> | <http://localhost:5184> after you start it |
| Setup | None | One time, about 10 minutes |
| Preview tickets from an XML, download CSV/JSON | Yes | Yes |
| Compare two IB1 versions | Yes | Yes |
| Compare with live Jira, review, and apply | No | Yes |
| Header badge | **Preview · files stay in your browser** | **Local Jira app** |

The website processes files in your browser. It never asks for credentials and cannot change Jira.

## 2. One-time setup

### What you need

- **Node.js 22.18 or newer.** Install the LTS version from <https://nodejs.org>. Check it in a terminal with
  `node --version`.
- **Git** and access to the repository `josephbrooks-scout/IB1-JIRA-SYNC`.
- **A Jira account that can open Traveller PRDFSI-35.** If you cannot open it in your browser, ask your
  Jira administrator for PRDFSI access first.

### Steps

1. **Install Node.js and Git** if you do not have them: Node.js LTS from <https://nodejs.org>, and Git from
   <https://git-scm.com/downloads> (macOS asks to install it automatically the first time you use `git`).
2. **Download the tool.** Open **Terminal** (macOS) or **PowerShell** (Windows) and run:

   ```bash
   git clone https://github.com/josephbrooks-scout/IB1-JIRA-SYNC.git
   ```

   This creates an `IB1-JIRA-SYNC` folder in your home folder.
3. **Start it.** Open the `IB1-JIRA-SYNC` folder and double-click:

   - macOS: **Start IB1 Jira Tickets.command** (the first time, if macOS blocks it, right-click it and
     choose **Open**).
   - Windows: **Start IB1 Jira Tickets.cmd** (if Windows SmartScreen warns, choose **More info → Run anyway**).

   The first time, it installs the tool and asks for your Jira email and a Jira API token:
   go to <https://id.atlassian.com/manage-profile/security/api-tokens>, select **Create API token**, name it
   `IB1 Jira Tickets`, and paste the token when asked (it shows as `*`). The tool checks the token with Jira
   and saves it only to the `.env` file in that folder. It warns you if your account cannot open
   PRDFSI-35 or lacks a permission that Apply needs.

Never commit, email, or paste your token or `.env` into chat. Prefer the terminal? `npm run setup` runs the
same guided setup.

## 3. Start the app

Each time you use the tool, double-click **Start IB1 Jira Tickets** in the `IB1-JIRA-SYNC` folder. It:

- downloads the latest version of the tool (when Git is available),
- asks for a new API token only if yours has expired,
- starts the app and opens <http://localhost:5184> in your browser.

Keep its window open while you work; close it (or press Ctrl+C) to stop. From a terminal, the equivalent is:

```bash
cd IB1-JIRA-SYNC
npm run jira:local:write
```

When it is ready, it prints:

```text
IB1 Jira Tickets v1.0.0 — local Jira app (compare, review and apply)
Open http://localhost:5184 in your browser. Keep this terminal open while you work; press Ctrl+C to stop.
```

Open <http://localhost:5184>. Use `localhost`, not `127.0.0.1`. Check that the header shows
**Local Jira app** and that the **Step 3 · Live Jira** panel shows **Connected · _N_ ECUs**.

> To look around without any chance of writing to Jira, start the read-only mode instead with
> `npm run jira:local:token`. You can compare and draft a review, but there is no Apply button.

## 4. Create or update tickets from an IB1 XML

![Local Jira app with a document loaded and its ECU selected](images/01-local-app-ready.png)

### Step 1: Load the IB1 XML

1. Select **Choose an IB1 document**, or drag the `.xml` file onto it.
2. Check the card: document name, version (`v…`), release date, ECU diagnostic address, and document ID.

Use the IB1 source XML. Generated HTML reports work only on **Compare IB1 versions**.

### Step 2: Check the ticket preview

![Ticket preview with counts and the planned ticket list](images/02-ticket-preview.png)

- The counts show **Normal blocks**, **Base / BBR blocks**, **Steps**, **Tickets**, and **Warnings**.
- Each block becomes one **Commissioning Step** ticket under the ECU. Its steps are not separate tickets;
  each step's full detail is in the block's description. Base / BBR blocks (marked `standardIBNB="true"` in the XML) show a
  **Base / BBR** badge and keep the `standard-block` label.
- Select any ticket to see exactly what will be written. **Jira markup** shows the raw description.
- Read the warnings in the yellow box. Identity problems, such as missing IDs or a missing version, will
  block Apply.
- **IB1 files that cover several ECUs** (for example the Radar belt, which lists 9 radar sensors): the tool
  handles only the document's first ECU (`DIAG-INFO`, for example 8178). Steps tagged for another sensor,
  such as `[SRR_FrLe]: …`, are left out of its tickets. A **Manual review sheet** box lists those steps by ECU,
  plus the shared blocks that have no sensor tag. Select **Download review sheet (CSV)** and handle those items
  by hand.
- Leave **Advanced settings** unchanged. The default ticket structure is **Block only**. **Block + steps**
  also creates a Workaround sub-task per step; **Step only** cannot be applied from the browser.

### Step 3: Select the matching ECU

1. Under **Live Jira ECU**, choose the ECU ticket. If exactly one ECU summary contains the document's
   diagnostic address, you can select **Select matching ECU PRDFSI-…**.
2. Check the message below the list:
   - Green **✓ … matches the document's diagnostic address …**: correct.
   - Red **… has diagnostic address …, but this document is ECU …**: wrong ECU. Compare stays disabled
     until you choose the right one.
   - Grey **… has no diagnostic address in its summary**: open the ECU in Jira and confirm it yourself.
3. Select **Offer to link existing tickets** only if tickets for these blocks or steps were created by
   hand before. Otherwise, leave it off.

### Step 4: Compare with live Jira

Select **Compare XML with live Jira**. The app reads the ECU's current tickets but writes nothing. The
**Review live Jira changes** section opens with the number of proposed changes, unchanged tickets, and
your progress (**Checked off**). The **All changes / Added / Changed / Removed** filters change only what
is shown.

If a red **Sync safety blockers** box appears, stop and see [Troubleshooting](#8-troubleshooting).

### Step 5: Decide on every change

![Reviewing a changed ticket: current Jira data next to the incoming IB1 data](images/03-review-decision.png)

For each item under **Proposed changes**:

1. Compare **Original data · Current Jira** with **Incoming data · Proposed from IB1**.
2. Under **1. Choose what to keep**, choose an option:

   | Change type | Options | What happens when you apply |
   | --- | --- | --- |
   | **+ Added** (new block or step) | **Use incoming data**, **Skip new ticket**, or **Merge and edit** | Creates the ticket, does nothing, or creates it with your edited text |
   | **~ Changed** | **Use incoming data**, **Keep original data**, or **Merge and edit** | Updates the ticket (with your text for a merge), reopens it for re-testing, and adds a comment. If it cannot be reopened, it gets the `ib1-spec-changed` label. **Keep original data** changes nothing. |
   | **Version refresh** | **Accept this change** or **Keep original data** | Records the new IB1 version only. Content and status do not change. |
   | **− Removed** | **Mark as Not Relevant** or **Keep original data** | Moves the ticket to Not Relevant (or adds the `ib1-removed` label) and comments. Nothing is deleted. |
   | **Link existing** | **Link existing ticket**, **Keep original data**, or **Link, merge and edit** | Connects a hand-made ticket to the IB1 item and keeps its content, unless you merge |

3. Select **I reviewed this change and confirm my decision**.
4. Select **Next unreviewed** and repeat until **Checked off** is complete.

Good to know:

- A new step can be created only if its new block is accepted. If you skip a new block, skip its steps
  too.
- Items **Held by sync safety** can only be kept or skipped.
- Changing a decision or editing merge text clears the check mark. Check it again when you are done.

### Step 6: Apply

![Apply panel showing the destination, the ready summary, and the confirmation](images/04-apply-ready.png)

1. In **Apply to Jira**, check the destination: `PRDFSI-35 → your ECU → Commissioning Step blocks`.
2. Read the **Ready** summary, for example *9 tickets to create · 1 ticket to update · 1 ticket to mark Not
   Relevant*. Until every change is checked off, this area tells you what is left.
3. Select **I confirm this is the correct ECU and authorize only my checked decisions to be applied to
   Jira**.
4. Select **Apply reviewed changes to Jira** and keep the page open until the result appears.

Apply reads Jira again first. If anything changed since your comparison, nothing is written and you are
asked to compare again. Reviews expire after one hour and when the app restarts.

### Step 7: Check the result

![Result of a successful apply with links to each ticket](images/05-apply-result.png)

- **Reviewed changes applied** lists every ticket with a link to Jira. The ECU ticket also gets a summary
  comment.
- Select **Compare Jira again**. Everything you applied now counts as unchanged. Anything you kept or
  skipped is proposed again for a later decision.
- **Apply incomplete — compare Jira again** means some writes failed. Note the issue keys and errors,
  select **Compare Jira again**, and review what remains. Do not recreate tickets by hand or reuse the old
  review: Jira writes are not transactional, so some changes may already exist.
- New block tickets get the ECU's **Assignee** and fields (**Scout Part No. (Target Part)**, **Main System and System
  Teams**, **Diagnostic Class**, **Interface Deviation**, **DRE**, **Diag DRE**, **Cop-Degree**,
  **Optioncode**, **Diag Address**, **Diagnostic Address**, **Purchasing Lead**, **DOIP Node**) copied from
  the ECU ticket, so fill those in on the ECU first. If the ECU is unassigned, its blocks are left Unassigned.
  The result line shows what was copied. Step sub-tasks are not changed.
- Fields the XML cannot provide, such as **PR Number**, stay empty for you to fill in Jira later. The tool
  never overwrites them.

## 5. When a new IB1 version arrives

Follow the same steps with the new XML and the same ECU. Tickets created by this tool are recognized by a
hidden sync key, not by their names. Changed content appears as **Changed**, new blocks and steps as
**Added**, removed ones as **Removed**, and tickets whose content is unchanged as **Version refresh**. A
file that is older than the version already in Jira is blocked, so old data can never overwrite newer
data.

## 6. Compare two IB1 versions

![Two IB1 versions compared side by side](images/06-compare-versions.png)

This page does not use Jira and works on the website and in the local app.

1. Select **Compare IB1 versions →** in the header.
2. Load the older file as **Baseline spec** and the newer file as **New version**. XML files and
   generated HTML reports can be mixed.
3. Use **Search changes**, the record type list, and **All / Changed / Added / Removed** to focus. Select a
   change to jump to it in both documents.
4. **Export report** downloads a JSON summary.

To practise, use `samples/baseline.xml` and `samples/new-version.xml` from the repository.

On the website you can also preview tickets without any setup. Load an XML, then use
**Download ticket plan** to export a Jira CSV or JSON file.

## 7. Stop, update, and get help

- **Stop the app:** close its window, or press `Ctrl+C` in it. Closing the browser tab does not stop it.
- **Update to the latest version:** stop the app and double-click **Start IB1 Jira Tickets** again. It
  downloads updates and reinstalls when needed. If it says it could not check for updates, run
  `git pull --ff-only` in the folder; if that reports local changes, ask the maintainer. Do not discard them.
- **Check your version:** it is shown in the page footer and when the app starts.
- **Get help:** contact the IB1 Jira Tickets maintainer. Include the app version, the step you were on, and
  the exact message. Never send your token or `.env` file.

## 8. Troubleshooting

| Message or symptom | What to do |
| --- | --- |
| `Missing or placeholder JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN` | Run `npm run setup` (or double-click **Start IB1 Jira Tickets**) and enter your email and token. |
| `Node.js 22.18 or newer is required` | Install the LTS version from <https://nodejs.org>, then double-click the Start file again. |
| `Port 5184 is already in use` | The app is already running in another terminal. Open <http://localhost:5184>, or press `Ctrl+C` in that terminal and start again. |
| `Jira did not accept this email and API token`, or `Jira request failed (401)` / `(403)` | Check the email you sign in to Jira with, create a new token, and run `npm run setup` again. |
| `PRDFSI-35 was not found or your account cannot access it` | Ask your Jira administrator for access to project PRDFSI. |
| Your ECU is missing from **Live Jira ECU** | Select **Refresh ECU list**. If it is still missing, it is hidden by your permissions or is not under PRDFSI-35. |
| Red diagnostic address message | Choose the ECU whose summary contains the document's diagnostic address. |
| `This review expired or was already applied` or `Jira changed since this review` | Select **Compare XML with live Jira** again and redo your decisions. |
| Blocker about missing IDs, missing version, or an older document | Ask the IB1 author for a complete, versioned XML export. |
| Blocker: `This IB1 lists several ECU IDs …, but no step is tagged for ECU …` | The step names don't carry a sensor tag that matches the first `DIAG-INFO` ECU. Check the IB1 by hand or ask the IB1 author. |
| Held item: `possible duplicate of PRDFSI-…` | Select **Offer to link existing tickets** and compare again. If it is still held, resolve the duplicate in Jira first. |
| Blocker: `… tickets would be updated and reopened, above the limit of 25` | Check that such a large change is expected. If it is, ask the maintainer to apply it with the command-line tool. |
| `HTML reports can be viewed on Compare IB1 versions…` | Use the IB1 source XML to create tickets. |
| The page is blank or stops responding | Check that the terminal is still running, then reload the page. Restart the app if needed. |

## 9. Presenting the tool to your team

A 10-minute demo that cannot change Jira:

1. **Website preview (2 minutes).** Open the website and load `tests/fixtures/ib1-jira-sample.xml` from the
   repository. Show the counts, the Base / BBR badge, a ticket description, and **Download ticket plan**.
2. **Compare versions (2 minutes).** Open **Compare IB1 versions** and load `samples/baseline.xml` and
   `samples/new-version.xml`.
3. **Live Jira, read only (4 minutes).** Start `npm run jira:local:token`, load an authorized IB1 XML,
   select its ECU, and show the green match. Compare, then walk through Added, Changed, and Removed items,
   the decision options, check-offs, and the Apply panel. Read-only mode has no Apply button.
4. **Wrap up (2 minutes).** Share this guide and the [safety rules](#ib1-jira-tickets-user-guide).

Do not demonstrate Apply on production tickets. To show a real Apply, use a disposable test ECU agreed with
the Jira owners.
