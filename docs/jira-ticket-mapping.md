# IB1 to Jira Ticket Mapping

This describes how the `Jira tickets` view and `npm run jira:plan` turn one IB1 XML into a Jira ticket plan. Public browser previews are read-only. The personal local `npm run jira:local:write` workflow supports live comparison, checked review decisions and an explicit Apply confirmation; `npm run jira:sync` requires a reviewed approval file. OAuth and `jira:local:token` remain read-only.

Code: [src/jira/ib1JiraPlan.ts](../src/jira/ib1JiraPlan.ts) (mapping) and [src/jira/exporters.ts](../src/jira/exporters.ts) (Jira markup, CSV, JSON).

## Hierarchy

```text
Vehicle / Traveller ticket (e.g. PRDFSI-35)      not touched by the tool
└── Electronic Control Unit ticket (e.g. PRDFSI-150)   one per IB1 / ECU-ID
    └── Commissioning Step block ticket                one per BLOCK; steps are in its description (default)
        └── Workaround step sub-task                    one per STEP / HMI-STEP (only in Block + steps mode)
```

The PRDFSI project exposes `Commissioning Step` as a standard issue type and `Workaround` as a sub-task issue type. This lets Jira represent the IB1 parent/child relationship instead of placing block and step tickets as siblings. Configure alternative project issue types with `JIRA_CHILD_ISSUE_TYPE` and `JIRA_STEP_ISSUE_TYPE`; the step issue type must be a sub-task type.

## ECU ticket

| Source in IB1 XML | Ticket |
| --- | --- |
| `NAME` | Summary |
| `DIAG-INFOS/DIAG-INFO/ECU-ID` | `Diag Address` (`0044`) and `Diagnostic Address` (`0x0044`) |
| `DIAG-INFO` protocols, PDX/ODX, `IB-DESCRIPTION` objectives and slaves | Description |
| `version`, `RELEASE-DATE` | Description |

If the ECU ticket already exists, enter its key (`--parent PRDFSI-150` on the CLI); the plan then only adds children. The ECU card shows a JQL query to find it by `Diag Address`. Human-owned fields such as part numbers, supplier, or VFF status are never planned.

If no `ECU-ID` exists, the 4-character prefix of the IB1 name is used and a warning is shown.

### IB1 documents that cover several ECUs

Some IB1 files, such as `81xx_Radarbelt`, list several `DIAG-INFO` ECU IDs, one per sensor. The tool handles only the first one (for example 8178, `MRR Front Center`):

- Each `DIAG-INFO/DESC` gives a sensor tag: the first word, then the first two letters of each following word (`MRR Front Center` → `MRR_FrCe`, `SRR Side Left` → `SRR_SiLe`).
- Steps and block parameters whose name or description starts with `[tag]` are kept only if the tag belongs to the handled ECU. Untagged steps are kept.
- A block whose steps all belong to other ECUs gets no ticket.
- Everything left out is put on the **manual review sheet**: other ECUs' steps (ECU ID, sensor tag, block, step, action), and blocks with no sensor tag, which are created under the handled ECU only and marked `All` (shared). Download it in the browser or with `npm run jira:plan -- <IB1.xml> --format review --out review.csv`.
- The ECU description gets an `Other ECUs in this IB1 (handled manually)` table.
- Apply is blocked only when tagged steps exist but none match the handled ECU.

## Child tickets

**Production adjustments:** the ECU ticket lists every `PRODUCTION-ADJUSTMENTS/IGNORED-DTCS/IGNORED-DTC` (DTC-TI, error code, status, area, LAS, TNR, SW versions, description, start/end date, KPM, AWE, reason). LAS is optional in the IB1 (on blocks, device blocks and ignored DTCs), so empty cells are normal.

**Device steps:** `DEVICE-STEP`s are handled like `STEP`/`HMI-STEP`, with step type `Device step (IB device)` and a `Device parameters` table.

**Commissioning time:** each applicable block ticket gets a `Commissioning time (IBNZ)` section with its own `BLOCK/IBNZ/VSI` as `IBNZ VSI [s]`, preserving the XML value (for example `0.5` seconds). Blocks without a time get no section. ECU tickets do not receive a commissioning-time summary or a sum across blocks; document-level estimates and reasons are not copied onto individual blocks.

**Block-only mode (default, `--granularity block`):** one `Commissioning Step` ticket per block, titled with the block name, and no step tickets. The block description includes the ECU name and ID, IB1 source (including the block's LAS and Area), block description, a `Conditions` section when the block has conditions enabled (build up, general, dependencies, resources, miscellaneous, manual operations), a `Commissioning time (IBNZ)` section when the block has an IBNZ time, a `Block parameters` table with the same columns as the IB Editor (Key, Description, Datatype, Value, Default Value, Parameter Type, Changeable), a `Steps` overview table (#, Step, Action, Runs inside), and then a `Step N: name` section with the full detail of each `STEP`/`HMI-STEP`:

The ECU name comes from the matched ECU ticket's Jira **Summary** when syncing to an existing ECU; when creating a new ECU, it comes from the IB1 name.

- step type (diagnostic or HMI), action, the loop it runs inside, and whether it is cyclic;
- the step description, REST request with request body and expected output, diagnostic service and parameters, wait time, HMI parameters, and TIS;
- `Conditional handling` for branch content such as "Abort button actuated".

A change to a block or any of its steps updates that block ticket. Each ticket is independently reviewed before apply.

**Block + steps mode (`--granularity nested`):** additionally creates one `Workaround` sub-task per step, titled `[block name] step name`, carrying that step's detail; a step change then updates the sub-task. Browser Apply accepts this mode when chosen under **Advanced settings**. **Step-only mode (`--granularity step`, CLI only):** step tickets are flat children of the ECU, and blocks without steps become a single ticket.

Structure handling:

- Nested `GROUP` elements are traversed. Group names appear in each block's source fields and ticket path; every block across every procedure group is planned.
- `NAME_EN` is preferred over the German `NAME` for standard blocks.
- `standardIBNB="true"` identifies a base/BBR block. The browser shows a blue **Base / BBR** badge and separate normal/BBR counts. Both block categories use `Commissioning Step` and retain their nested steps; BBR keeps the `standard-block` label. Report colors and block names are not used as substitutes for XML metadata.
- Blocks inside `SWITCH/CASE` get the case name appended: `[coding (LHD)] write coding`.
- `LOOP`s do not become tickets. Their inner steps do, with the loop name, poll interval and timeout in a `Runs inside` field.
- `BRANCH`/`IF`/`ELSEIF`/`ELSE` content (for example the generic "Abort button actuated" path) is listed under `Conditional handling` on the surrounding steps instead of becoming tickets.
- `VALUE-REF` references are resolved to the block parameter value, for example `2500 (block parameter "wait_after_reset")`.
- Repeated titles get a ` (2)` suffix and a warning.

Step descriptions include the IB1 source context, the step description, the REST method, URI and pretty-printed request body, the UDS service, DID and parameters table, wait times, HMI parameters, test instructions, and the sync key.

Labels: `ib1`, `ecu-<id>`, `ib1-step` or `ib1-block`, plus `standard-block`, `optional` and `hmi` where they apply, and any extra labels you enter.

## Fields copied from the ECU

The IB1 XML does not contain project data such as part numbers or teams. When a new block ticket is created, these Jira fields are copied from its ECU ticket (empty ECU fields are skipped): `Assignee`, `Scout Part No. (Target Part)`, `Main System and System Teams`, `Diagnostic Class`, `Interface Deviation`, `DRE`, `Diag DRE`, `Cop-Degree`, `Optioncode`, `Diag Address`, `Diagnostic Address`, `Purchasing Lead`, `DOIP Node`. The exception is `Assignee`: if the ECU is unassigned, the block is set to Unassigned rather than keeping Jira's project default assignee. Step sub-tasks are not changed. The list is `DEFAULT_INHERITED_ECU_FIELDS` in `src/jira/jiraSync.ts`.

Fields are copied in a separate edit after creation, so a field missing from the Jira edit screen never blocks creating the ticket; the apply result reports what was copied or why it was not. Later IB1 updates change only summary, description and labels, so fields people fill in afterwards (for example `PR Number` or a reassignment) are never overwritten.

To fill these fields on block tickets created before this behavior existed, preview and then apply (only empty block fields are filled; values people entered are kept). Add `--replace-assignee` to also reassign blocks whose assignee differs from the ECU's, for example blocks that got Jira's project default:

```bash
npm run jira:ecu-fields -- --ecu PRDFSI-78 --replace-assignee
npm run jira:ecu-fields -- --ecu PRDFSI-78 --replace-assignee --apply
```

## Sync key

Every planned ticket carries a key `ib1:<ECU-ID>:<element id>`, for example `ib1:0044:uuid_444ec0fa-...`. It is printed at the end of the description and exported as the `IB1 Key` CSV column.

The key is scoped by ECU because IB1 revision notes show UUIDs being copied between sibling IB1 documents. When an element has no `id`, a position-based key is used and the file is held for review, because such keys are not stable between versions.

## Sync rules

`npm run jira:sync` stores the key on each ticket it creates or adopts, as the hidden issue property `ib1.sync` (key, content hash, IB1 name and version). A dry-run report compares current Jira content with the incoming source and is reviewed in `#/review`. Re-running against the same or a newer IB1 compares by that key:

| Situation | What happens |
| --- | --- |
| New block | `Commissioning Step` ticket created under the ECU |
| New step | Added to its block ticket's description (Block + steps mode: `Workaround` sub-task under the block) |
| Content changed | Presented for review: accept incoming, keep current, or manually merge summary/description. Accepted changes reopen the ticket (or add `ib1-spec-changed`) |
| Only version or date changed | Presented for review; acceptance refreshes the hidden property without changing status |
| Same content | Nothing written |
| Step/block removed from the IB1 | Presented for review: accept to move to `Not Relevant` (or label `ib1-removed`), or keep the current ticket |
| Hand-made ticket with the same name | **Held** as a possible duplicate. With `--adopt` (or the local linking checkbox): only an unambiguous name/type/parent match is offered for linking. Accept preserves current content and status; merge explicitly saves reviewed summary/description without changing status |
| Ticket created from a different IB1 for the same ECU | Left untouched |
| ECU ticket created by this tool (`--create-ecu`) | Description refreshed on each new version of the same IB1 document. Hand-made ECU tickets are never edited |
| File older than the version already synced | Blocked, so an old file can never overwrite newer data |

The whole file is **blocked** (nothing is written) when: the ECU ticket is missing (unless `--create-ecu`) or ambiguous; the file is older than the version already synced; the plan has review warnings (missing/duplicate ids, no ECU-ID); hand-made tickets look like IB1 blocks/steps but do not match (try another `--granularity` with `--adopt`, or `--ignore-unmanaged`); a managed issue has the wrong Jira issue type or parent for the requested nesting; or more than `--max-updates` (default 25) tickets would be reopened. Existing flat tickets are not silently moved or converted; resolve migration blockers in Jira before syncing nested mode.

All proposed changes require an individual review choice and check-off. Merged descriptions are saved as user-reviewed content; the next source comparison will surface the difference again. The approval file is bound to the exact Jira/source snapshot and all files in a batch are validated before any write. After applying, a summary comment is added to the ECU ticket. Status names can be changed with `JIRA_REOPEN_STATUS` and `JIRA_REMOVED_STATUS`.

The local browser write workflow requires an existing ECU beneath PRDFSI-35
and the default nested issue types. It builds the plan server-side and binds
review decisions to the full source/planning and Jira-state snapshot, including
existing descriptions, labels, status and sync properties. Before Apply it reads
the hierarchy and Jira state again; stale, expired, unchecked and reused reviews
are rejected before writes. A review is consumed before the first write, so
partial failures require fresh comparison. No transaction or rollback is
promised. Potentially successful failed writes are not automatically retried
after server errors, to avoid creating duplicates. HTML ticket creation remains
disabled pending validation of an authorized report; HTML document comparison
is still available.

```bash
npm run jira:sync -- path/to/IB1.xml --parent PRDFSI-150 --report review.json
# Open http://localhost:5173/#/review and export approvals after checking off every change.
npm run jira:sync -- path/to/IB1.xml --parent PRDFSI-150 --apply --approval-file ib1-jira-approvals.json
```

Git branch baselines and conflict checks are not yet integrated; this review compares incoming IB1 content with Jira.

## CSV import

The CSV targets the Jira Cloud CSV importer:

- `Issue Id` / `Parent Id` link a new ECU row to its children in the same import.
- `Parent` holds the existing ECU key when one was given.
- `Labels` is repeated, one label per column.
- `Description` uses Jira wiki markup.
- `IB1 Key`: map it to a custom text field if one exists, or ignore it. The key also appears in the description.

Check `Child issue type` before importing. It defaults to `Commissioning Step` (the type used under ECU tickets in PRDFSI) and must match an issue type that is allowed under `Electronic Control Unit` in the project.

## Not yet covered

- Automatic intake (watching a mailbox, SharePoint or share folder) and scheduled runs in GitHub Actions, then Azure/AWS.
- Attaching the source IB1 file to the ECU ticket, and notifications.
- HTML-only inputs, because they have no stable ids.
