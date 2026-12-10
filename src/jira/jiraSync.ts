// Turns an IB1 ticket plan plus the current Jira state into sync actions, then applies them.
// Routine changes are applied automatically; anything that could lose work or create duplicates is held for a person.
import type { DescriptionSection, JiraTicketPlan, PlannedTicket } from './ib1JiraPlan.ts'
import { ticketWikiDescription, toJiraWikiMarkup } from './exporters.ts'
import type { JiraApi, JiraIssueRef } from './jiraClient.ts'
import { reviewActionId } from './review.ts'

export const SYNC_PROPERTY = 'ib1.sync'
export const SPEC_CHANGED_LABEL = 'ib1-spec-changed'
export const REMOVED_LABEL = 'ib1-removed'

export type SyncProperty = {
  key: string
  hash: string
  ibName: string
  ibVersion: string
  ecuId: string
  syncedAt: string
  removedIn?: string
}

export type SyncOptions = {
  parentKey: string
  createEcu: boolean
  vehicleKey: string
  allowRemovals: boolean
  adopt: boolean
  ignoreUnmanaged: boolean
  maxUpdates: number
  reopenStatus: string
  removedStatus: string
  diagAddressField: string
  diagnosticAddressField: string
  // Jira field names whose values on the ECU ticket are copied to each new block ticket.
  inheritedEcuFields: string[]
}

export const DEFAULT_INHERITED_ECU_FIELDS = [
  'Assignee',
  'Scout Part No. (Target Part)',
  'Main System and System Teams',
  'Diagnostic Class',
  'Interface Deviation',
  'DRE',
  'Diag DRE',
  'Cop-Degree',
  'Optioncode',
  'Diag Address',
  'Diagnostic Address',
  'Purchasing Lead',
  'DOIP Node',
]

export const DEFAULT_SYNC_OPTIONS: SyncOptions = {
  parentKey: '',
  createEcu: false,
  vehicleKey: '',
  allowRemovals: false,
  adopt: false,
  ignoreUnmanaged: false,
  maxUpdates: 25,
  reopenStatus: 'Open',
  removedStatus: 'Not Relevant',
  diagAddressField: 'Diag Address',
  diagnosticAddressField: 'Diagnostic Address',
  inheritedEcuFields: DEFAULT_INHERITED_ECU_FIELDS,
}

export type ExistingChild = {
  key: string
  parentKey: string
  summary: string
  description: unknown
  status: string
  issueType: string
  labels: string[]
  property: SyncProperty | null
}

export type JiraState = {
  ecuKey: string | null
  ecuCandidates: Array<{ key: string; summary: string; description: unknown; property: SyncProperty | null }>
  ecuError: string
  children: ExistingChild[]
}

export type SyncActionType = 'create-ecu' | 'update-ecu' | 'create' | 'update' | 'refresh' | 'unchanged' | 'adopt' | 'remove'

export type SyncAction = {
  type: SyncActionType
  summary: string
  issueKey?: string
  ticket?: PlannedTicket
  current?: { summary: string; description: unknown; status: string }
  hash?: string
  status?: string
  property?: SyncProperty
  reason?: string
  held?: string
}

export type SyncPlan = {
  plan: JiraTicketPlan
  ecuKey: string | null
  blockers: string[]
  notes: string[]
  actions: SyncAction[]
}

export type SyncOutcome = {
  type: SyncActionType
  summary: string
  issueKey?: string
  ok: boolean
  detail?: string
  error?: string
}

export type SyncResult = {
  status: 'applied' | 'partial' | 'blocked'
  ecuKey: string | null
  outcomes: SyncOutcome[]
  held: number
  errors: number
}

export type ApplyDecision = {
  choice: 'accept' | 'keep' | 'merge'
  checked: boolean
  summary?: string
  description?: string
}

const CHANGE_TYPES: SyncActionType[] = ['create-ecu', 'create', 'update', 'adopt', 'remove']
// Listed in reports, but not counted as a change worth an ECU summary comment.
const LISTED_TYPES: SyncActionType[] = [...CHANGE_TYPES, 'update-ecu']

export async function readJiraState(api: JiraApi, plan: JiraTicketPlan, options: SyncOptions): Promise<JiraState> {
  const state: JiraState = { ecuKey: null, ecuCandidates: [], ecuError: '', children: [] }

  try {
    if (options.parentKey) {
      const parent = await api.getIssue(options.parentKey, [SYNC_PROPERTY])

      if (parent) {
        state.ecuCandidates = [toCandidate(parent)]
      } else {
        state.ecuError = `ECU ticket ${options.parentKey} was not found or is not visible to the sync account.`
      }
    } else {
      state.ecuCandidates = (await api.searchIssues(plan.ecu.lookupJql, [SYNC_PROPERTY])).map(toCandidate)
    }
  } catch (error) {
    state.ecuError = `Could not look up the ECU ticket: ${errorMessage(error)}`
  }

  if (state.ecuCandidates.length === 1) {
    state.ecuKey = state.ecuCandidates[0].key
    const directChildren = await api.searchIssues(`parent = ${state.ecuKey} ORDER BY key ASC`, [SYNC_PROPERTY])
    state.children = directChildren.map((child) => toExistingChild(child, state.ecuKey!))

    if (plan.options.granularity === 'nested') {
      const nestedChildren = await Promise.all(
        directChildren.map(async (parent) => ({
          parentKey: parent.key,
          issues: await api.searchIssues(`parent = ${parent.key} ORDER BY key ASC`, [SYNC_PROPERTY]),
        })),
      )

      state.children.push(
        ...nestedChildren.flatMap(({ parentKey, issues }) =>
          issues.map((issue) => toExistingChild(issue, parentKey)),
        ),
      )
    }
  } else if (!state.ecuError && !state.ecuCandidates.length && options.createEcu && options.vehicleKey) {
    // Catch a mistyped --vehicle before anything is written; Jira would otherwise reject the ECU and every child.
    try {
      if (!(await api.getIssue(options.vehicleKey))) {
        state.ecuError = `Vehicle ticket ${options.vehicleKey} (--vehicle) was not found or is not visible to the sync account.`
      }
    } catch (error) {
      state.ecuError = `Could not look up the vehicle ticket ${options.vehicleKey}: ${errorMessage(error)}`
    }
  }

  return state
}

export function planSync(inputPlan: JiraTicketPlan, state: JiraState, options: SyncOptions): SyncPlan {
  const ecuName = state.ecuCandidates.length === 1 ? state.ecuCandidates[0].summary.trim() : ''
  const plan = ecuName ? planWithEcuName(inputPlan, ecuName) : inputPlan
  const blockers = [...plan.reviewReasons]
  const notes: string[] = []
  const actions: SyncAction[] = []
  const { source } = plan

  if (state.ecuError) {
    blockers.push(state.ecuError)
  } else if (state.ecuCandidates.length > 1) {
    blockers.push(
      `Several ECU tickets match ECU ${plan.ecu.ecuId} (${state.ecuCandidates.map((candidate) => candidate.key).join(', ')}). Pass the right one with --parent.`,
    )
  } else if (!state.ecuKey) {
    if (options.createEcu) {
      actions.push({ type: 'create-ecu', summary: plan.ecu.summary })
    } else {
      blockers.push(
        `No ECU ticket found for ECU ${plan.ecu.ecuId} (${plan.ecu.lookupJql}). Pass --parent KEY, or --create-ecu to create one.`,
      )
    }
  } else {
    // Only ECU tickets this tool created from the same IB1 document are kept in sync; hand-made ones are never edited.
    const ecuProperty = state.ecuCandidates[0]?.property
    const ecuHash = ecuContentHash(plan)

    if (
      ecuProperty?.key === `ib1:${plan.ecu.ecuId}:ecu` &&
      ecuProperty.ibName === source.ibName &&
      (ecuProperty.hash !== ecuHash || ecuProperty.ibVersion !== source.version)
    ) {
      actions.push({
        type: 'update-ecu',
        summary: plan.ecu.summary,
        issueKey: state.ecuKey,
        current: {
          summary: state.ecuCandidates[0].summary,
          description: state.ecuCandidates[0].description,
          status: '',
        },
        hash: ecuHash,
        property: ecuProperty,
        reason: `ECU description refreshed from v${ecuProperty.ibVersion}`,
      })
    }
  }

  const managed = new Map<string, ExistingChild>()
  const unmanaged: ExistingChild[] = []
  const otherDocuments = new Map<string, number>()

  state.children.forEach((child) => {
    if (!child.property) {
      unmanaged.push(child)
    } else if (child.property.ibName === source.ibName) {
      if (managed.has(child.property.key)) {
        blockers.push(`Several Jira tickets use sync key ${child.property.key}. Resolve duplicate managed tickets before applying.`)
      }
      managed.set(child.property.key, child)
    } else {
      otherDocuments.set(child.property.ibName, (otherDocuments.get(child.property.ibName) ?? 0) + 1)
    }
  })

  otherDocuments.forEach((count, ibName) => {
    notes.push(`${count} ticket(s) under this ECU come from another IB1 document ("${ibName}") and are left untouched.`)
  })

  const newerVersion = Array.from(managed.values()).find(
    (child) => compareVersions(child.property!.ibVersion, source.version) > 0,
  )

  if (newerVersion) {
    blockers.push(
      `Jira was already synced from ${source.ibName} v${newerVersion.property!.ibVersion} (e.g. ${newerVersion.key}); this file is older (v${source.version}).`,
    )
  }

  const claimed = new Set<string>()
  const managedByKey = new Map(Array.from(managed.values(), (child) => [child.property!.key, child]))
  const matchedParents = new Map(Array.from(managedByKey, ([ibKey, child]) => [ibKey, child.key]))

  plan.tickets.forEach((ticket) => {
    const hash = ticketContentHash(ticket)
    const existing = managed.get(ticket.ibKey)

    if (existing) {
      const property = existing.property!

      const expectedParent = ticket.parentIbKey
        ? matchedParents.get(ticket.parentIbKey)
        : state.ecuKey

      if (existing.issueType && existing.issueType !== ticket.issueType) {
        blockers.push(
          `${existing.key} "${existing.summary}" is currently ${existing.issueType}, but this plan requires ${ticket.issueType}. Move/migrate it in Jira before syncing this granularity.`,
        )
      } else if (ticket.parentIbKey && !expectedParent) {
        blockers.push(
          `${existing.key} "${existing.summary}" is a step ticket, but its planned block has no matching Jira ticket. Resolve the block before syncing this granularity.`,
        )
      } else if (expectedParent && existing.parentKey !== expectedParent) {
        blockers.push(
          `${existing.key} "${existing.summary}" is under ${existing.parentKey}, but this plan requires it under ${expectedParent}. Move/migrate it in Jira before syncing this granularity.`,
        )
      }

      if (property.removedIn || property.hash !== hash) {
        actions.push({
          type: 'update',
          summary: ticket.summary,
          issueKey: existing.key,
          ticket,
          current: { summary: existing.summary, description: existing.description, status: existing.status },
          hash,
          status: existing.status,
          property,
          reason: property.removedIn ? `back in the IB1 after removal in v${property.removedIn}` : 'IB1 content changed',
        })
      } else if (property.ibVersion !== source.version) {
        actions.push({
          type: 'refresh',
          summary: ticket.summary,
          issueKey: existing.key,
          ticket,
          current: { summary: existing.summary, description: existing.description, status: existing.status },
          hash,
        })
      } else {
        actions.push({
          type: 'unchanged',
          summary: ticket.summary,
          issueKey: existing.key,
          ticket,
          current: { summary: existing.summary, description: existing.description, status: existing.status },
          hash,
        })
      }

      return
    }

    const namedMatches = unmanaged.filter((child) => !claimed.has(child.key) && looksLikeTicket(child.summary, ticket))
    const expectedParent = ticket.parentIbKey ? matchedParents.get(ticket.parentIbKey) : state.ecuKey
    const scopedMatches = namedMatches.filter(child => child.parentKey === expectedParent && child.issueType === ticket.issueType)
    const match = scopedMatches.length === 1 ? scopedMatches[0] : namedMatches[0]

    if (match) {
      claimed.add(match.key)
      const safeToAdopt = scopedMatches.length === 1
      if (options.adopt && safeToAdopt) matchedParents.set(ticket.ibKey, match.key)
      actions.push(
        options.adopt && safeToAdopt
          ? {
              type: 'adopt',
              summary: ticket.summary,
              issueKey: match.key,
              ticket,
              current: { summary: match.summary, description: match.description, status: match.status },
              hash,
              reason: `existing "${match.summary}"`,
            }
          : {
              type: 'create',
              summary: ticket.summary,
              ticket,
              current: { summary: match.summary, description: match.description, status: match.status },
              hash,
              held: !safeToAdopt
                ? `possible duplicate of ${match.key} "${match.summary}" — matching Jira type and parent are missing or ambiguous. Resolve in Jira before linking.`
                : `possible duplicate of ${match.key} "${match.summary}" — to link it instead, compare again with existing-ticket linking enabled (CLI: --adopt)`,
            },
      )
    } else {
      actions.push({ type: 'create', summary: ticket.summary, ticket, hash })
    }
  })

  const plannedKeys = new Set(plan.tickets.map((ticket) => ticket.ibKey))

  managed.forEach((child, key) => {
    if (!plannedKeys.has(key) && !child.property!.removedIn) {
      actions.push({
        type: 'remove',
        summary: child.summary,
        issueKey: child.key,
        current: { summary: child.summary, description: child.description, status: child.status },
        status: child.status,
        property: child.property!,
        reason: `no longer in ${source.ibName} v${source.version}`,
        held: options.allowRemovals ? undefined : 'removals need review: mark the ticket Not Relevant or keep it',
      })
    }
  })

  const leftovers = unmanaged.filter((child) => !claimed.has(child.key))

  if (leftovers.length && !options.ignoreUnmanaged) {
    const similar = leftovers.filter((child) => plan.tickets.some((ticket) => looksLikeBlockOrStep(child.summary, ticket)))

    if (similar.length) {
      blockers.push(
        `${similar.length} existing ticket(s) under the ECU look like IB1 blocks/steps but do not match the planned tickets one-to-one (${similar
          .slice(0, 5)
          .map((child) => child.key)
          .join(', ')}${similar.length > 5 ? ', …' : ''}). Try --granularity ${plan.options.granularity === 'step' ? 'block' : 'step'} with --adopt, or pass --ignore-unmanaged.`,
      )
    } else {
      notes.push(`${leftovers.length} ticket(s) under the ECU were not created by this tool and are left untouched.`)
    }
  }

  const updates = actions.filter((action) => action.type === 'update').length

  if (updates > options.maxUpdates) {
    blockers.push(`${updates} tickets would be updated and reopened, above the limit of ${options.maxUpdates}. Check that this IB1 change is expected; if so, apply it with the CLI using --max-updates ${updates}.`)
  }

  return { plan, ecuKey: state.ecuKey, blockers, notes, actions }
}

function planWithEcuName(plan: JiraTicketPlan, ecuName: string): JiraTicketPlan {
  return {
    ...plan,
    tickets: plan.tickets.map((ticket) => ({
      ...ticket,
      sections: ticket.sections.map((section) => {
        if (section.kind !== 'fields' || section.title !== 'IB1 source') {
          return section
        }

        const hasEcuName = section.rows.some(([key]) => key === 'ECU name')
        const rows = section.rows.map(
          ([key, value]): [string, string] => [key, key === 'ECU name' ? ecuName : value],
        )

        if (!hasEcuName) {
          rows.push(['ECU name', ecuName])
        }

        return { ...section, rows }
      }),
    })),
  }
}

export async function applySync(
  api: JiraApi,
  syncPlan: SyncPlan,
  options: SyncOptions,
  now: () => Date = () => new Date(),
  decisions?: Record<string, ApplyDecision>,
): Promise<SyncResult> {
  const held = syncPlan.actions.filter((action, index) => {
    const decision = decisions?.[reviewActionId(action, index)]
    if (decision?.choice === 'keep') return false
    return action.held && !(action.type === 'remove' && decision?.choice === 'accept' && decision.checked)
  }).length

  if (syncPlan.blockers.length) {
    return { status: 'blocked', ecuKey: syncPlan.ecuKey, outcomes: [], held, errors: 0 }
  }

  const actionByTicketKey = new Map(
    syncPlan.actions.filter((action) => action.ticket).map((action) => [action.ticket!.ibKey, action]),
  )
  const dependencyBlockers = syncPlan.actions.flatMap((action, index) => {
    const ticket = action.ticket

    if (!ticket?.parentIbKey) return []

    const parentAction = actionByTicketKey.get(ticket.parentIbKey)
    if (!parentAction) return [`${action.summary} cannot be attached because its planned block is missing.`]
    if (parentAction.issueKey) return []

    const parentDecision = decisions?.[reviewActionId(parentAction, syncPlan.actions.indexOf(parentAction))]
    const parentWillBeCreated =
      parentAction.type === 'create' &&
      parentDecision?.choice !== 'keep' &&
      !parentAction.held

    if (!parentWillBeCreated && decisions?.[reviewActionId(action, index)]?.choice !== 'keep') {
      return [`${action.summary} cannot be applied because its block "${parentAction.summary}" will not exist in Jira.`]
    }

    return []
  })

  if (dependencyBlockers.length) {
    syncPlan.blockers.push(...dependencyBlockers)
    return { status: 'blocked', ecuKey: syncPlan.ecuKey, outcomes: [], held, errors: 0 }
  }

  const { plan } = syncPlan
  const outcomes: SyncOutcome[] = []
  let ecuKey = syncPlan.ecuKey
  const issueKeysByTicket = new Map(
    syncPlan.actions.flatMap((action) => action.ticket && action.issueKey ? [[action.ticket.ibKey, action.issueKey] as const] : []),
  )
  const propertyFor = (ticket: PlannedTicket, hash: string): SyncProperty => ({
    key: ticket.ibKey,
    hash,
    ibName: plan.source.ibName,
    ibVersion: plan.source.version,
    ecuId: plan.ecu.ecuId,
    syncedAt: now().toISOString(),
  })
  const versionLabel = `${plan.source.ibName} v${plan.source.version}`
  let inheritedFields: Promise<InheritedEcuFields> | undefined
  let warnedInherited = false

  for (const [index, action] of syncPlan.actions.entries()) {
    const decision = decisions?.[reviewActionId(action, index)]

    if (
      action.type === 'unchanged' ||
      decision?.choice === 'keep' ||
      (action.held && !(action.type === 'remove' && decision?.choice === 'accept' && decision.checked))
    ) {
      continue
    }

    const outcome: SyncOutcome = { type: action.type, summary: action.summary, issueKey: action.issueKey, ok: true }

    try {
      if (action.type === 'create-ecu') {
        ecuKey = await createEcuTicket(api, plan, options, now, decision)
        outcome.issueKey = ecuKey
      } else if (action.type === 'update-ecu') {
        const summary = decision?.choice === 'merge' ? decision.summary! : plan.ecu.summary
        const description =
          decision?.choice === 'merge' ? decision.description! : ecuWikiDescription(plan)
        const hash =
          decision?.choice === 'merge'
            ? mergedContentHash(summary, description)
            : action.hash!

        await api.editIssue(action.issueKey!, { summary, description })
        await api.setProperty(action.issueKey!, SYNC_PROPERTY, {
          ...action.property!,
          hash,
          ibVersion: plan.source.version,
          syncedAt: now().toISOString(),
        })
      } else if (!ecuKey) {
        throw new Error('No ECU ticket available to attach to.')
      } else if (action.type === 'create') {
        const ticket = action.ticket!
        const summary = decision?.choice === 'merge' ? decision.summary! : ticket.summary
        const description =
          decision?.choice === 'merge' ? decision.description! : ticketWikiDescription(ticket)
        const hash =
          decision?.choice === 'merge'
            ? mergedContentHash(summary, description)
            : action.hash!
        const parentKey = ticket.parentIbKey ? issueKeysByTicket.get(ticket.parentIbKey) : ecuKey

        if (!parentKey) {
          throw new Error(`Could not resolve the Jira parent for "${ticket.summary}".`)
        }

        outcome.issueKey = await api.createIssue(
          {
            project: { key: plan.options.projectKey },
            issuetype: { name: ticket.issueType },
            parent: { key: parentKey },
            summary,
            description,
            labels: ticket.labels,
          },
          [{ key: SYNC_PROPERTY, value: propertyFor(ticket, hash) }],
        )
        issueKeysByTicket.set(ticket.ibKey, outcome.issueKey)

        if (ticket.kind === 'block' && options.inheritedEcuFields.length) {
          const blockKey = outcome.issueKey
          const ecuForFields = ecuKey
          inheritedFields ??= readInheritedEcuFields(api, ecuForFields, options.inheritedEcuFields)

          try {
            const inherited = await inheritedFields
            const copied = Object.keys(inherited.values)

            if (copied.length) await api.editIssue(blockKey, inherited.values)
            outcome.detail = [
              copied.length
                ? `copied from ECU: ${copied.map((id) => inherited.values[id] === null ? `${inherited.names[id]} (none)` : inherited.names[id]).join(', ')}`
                : '',
              ...(warnedInherited ? [] : inherited.warnings),
            ].filter(Boolean).join('; ') || undefined
            warnedInherited = true
          } catch (error) {
            outcome.detail = `created, but ECU fields were not copied: ${errorMessage(error)}`
          }
        }
      } else if (action.type === 'update') {
        const ticket = action.ticket!
        const key = action.issueKey!
        const summary = decision?.choice === 'merge' ? decision.summary! : ticket.summary
        const description =
          decision?.choice === 'merge' ? decision.description! : ticketWikiDescription(ticket)
        const hash =
          decision?.choice === 'merge'
            ? mergedContentHash(summary, description)
            : action.hash!

        await api.editIssue(key, { summary, description }, ticket.labels)
        await api.setProperty(key, SYNC_PROPERTY, propertyFor(ticket, hash))
        outcome.detail = await moveToStatus(api, key, action.status ?? '', options.reopenStatus, SPEC_CHANGED_LABEL)
        await api.addComment(
          key,
          `IB1 spec changed in *${versionLabel}* (${action.reason}). Summary and description were updated by the IB1 sync; please re-test.`,
        )
      } else if (action.type === 'refresh') {
        await api.setProperty(action.issueKey!, SYNC_PROPERTY, propertyFor(action.ticket!, action.hash!))
      } else if (action.type === 'adopt') {
        const ticket = action.ticket!

        const fields = decision?.choice === 'merge'
          ? { summary: decision.summary!, description: decision.description! }
          : {}
        const hash = decision?.choice === 'merge'
          ? mergedContentHash(decision.summary!, decision.description!)
          : action.hash!
        await api.editIssue(action.issueKey!, fields, ticket.labels)
        await api.setProperty(action.issueKey!, SYNC_PROPERTY, propertyFor(ticket, hash))
        await api.addComment(
          action.issueKey!,
          `Linked to IB1 ${ticket.kind === 'block' ? 'block' : 'step'} "${ticket.summary}" from *${versionLabel}*. Future IB1 changes will update this ticket.`,
        )
      } else if (action.type === 'remove') {
        const key = action.issueKey!

        outcome.detail = await moveToStatus(api, key, action.status ?? '', options.removedStatus, REMOVED_LABEL)
        await api.setProperty(key, SYNC_PROPERTY, { ...action.property!, removedIn: plan.source.version, syncedAt: now().toISOString() })
        await api.addComment(key, `This item is no longer in *${versionLabel}*. Moved by the IB1 sync; nothing was deleted.`)
      }
    } catch (error) {
      outcome.ok = false
      outcome.error = errorMessage(error)
    }

    outcomes.push(outcome)
  }

  const changes = outcomes.filter((outcome) => outcome.ok && CHANGE_TYPES.includes(outcome.type))

  if (ecuKey && changes.length) {
    const count = (type: SyncActionType) => changes.filter((outcome) => outcome.type === type).length

    try {
      await api.addComment(
        ecuKey,
        `IB1 sync from *${versionLabel}*: ${count('create')} created, ${count('update')} updated/reopened, ${count('adopt')} linked, ${count('remove')} marked not relevant${held ? `, ${held} held for review` : ''}.`,
      )
    } catch (error) {
      outcomes.push({ type: 'unchanged', summary: 'ECU summary comment', issueKey: ecuKey, ok: false, error: errorMessage(error) })
    }
  }

  const errors = outcomes.filter((outcome) => !outcome.ok).length

  return { status: errors || held ? 'partial' : 'applied', ecuKey, outcomes, held, errors }
}

function ecuWikiDescription(plan: JiraTicketPlan) {
  return toJiraWikiMarkup(plan.ecu.sections, `ib1:${plan.ecu.ecuId}:ecu`)
}

export type InheritedEcuFields = {
  // Writable values keyed by Jira field ID; empty ECU fields are omitted, except a null assignee.
  values: Record<string, unknown>
  names: Record<string, string>
  warnings: string[]
}

// An empty ECU assignee is copied as "Unassigned" so Jira's project default assignee is not left on the block.
const COPY_EMPTY_FIELD_IDS = new Set(['assignee'])

export async function readInheritedEcuFields(api: JiraApi, ecuKey: string, fieldNames: string[]): Promise<InheritedEcuFields> {
  const result: InheritedEcuFields = { values: {}, names: {}, warnings: [] }
  const jiraFields = await api.getFields()

  for (const name of fieldNames) {
    const named = jiraFields.filter((field) => field.name.trim().toLowerCase() === name.trim().toLowerCase())
    const systemFields = named.filter((field) => !field.id.startsWith('customfield_'))
    const matches = named.length > 1 && systemFields.length === 1 ? systemFields : named

    if (matches.length === 1) {
      result.names[matches[0].id] = matches[0].name
    } else {
      result.warnings.push(matches.length
        ? `Jira has ${matches.length} fields named "${name}"; it was not copied`
        : `Jira has no field named "${name}"`)
    }
  }

  const ids = Object.keys(result.names)
  if (!ids.length) return result

  const ecu = await api.getIssue(ecuKey, [], ids)
  if (!ecu) throw new Error(`ECU ticket ${ecuKey} is not visible to this account.`)

  for (const id of ids) {
    const value = toWritableFieldValue(ecu.fields[id])
    if (!isEmptyFieldValue(value)) result.values[id] = value
    else if (COPY_EMPTY_FIELD_IDS.has(id)) result.values[id] = null
  }

  return result
}

// Read responses include display-only keys (self, value, avatars); Jira writes need just the identifier.
export function toWritableFieldValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toWritableFieldValue).filter((item) => !isEmptyFieldValue(item))
  if (!value || typeof value !== 'object') return value

  const record = value as Record<string, unknown>
  if (typeof record.accountId === 'string') return { accountId: record.accountId }
  if (typeof record.id === 'string' || typeof record.id === 'number') {
    return { id: String(record.id), ...(record.child ? { child: toWritableFieldValue(record.child) } : {}) }
  }

  return value
}

function isEmptyFieldValue(value: unknown) {
  return value === null || value === undefined || (typeof value === 'string' && !value.trim())
    || (Array.isArray(value) && !value.length)
}

export type EcuFieldBackfill = {
  key: string
  summary: string
  fields: string[]
  ok: boolean
  error?: string
}

// Fills only empty inherited fields on existing tool-managed block tickets; values people entered are kept,
// except fields named in replaceFields, which are set to the ECU value whenever they differ.
export async function backfillEcuFields(
  api: JiraApi,
  ecuKey: string,
  options: { fieldNames: string[]; blockIssueType: string; apply: boolean; replaceFields?: string[] },
): Promise<{ warnings: string[]; blocks: EcuFieldBackfill[] }> {
  const inherited = await readInheritedEcuFields(api, ecuKey, options.fieldNames)
  const ids = Object.keys(inherited.values)
  const replace = new Set((options.replaceFields ?? []).map((name) => name.trim().toLowerCase()))
  const children = await api.searchIssues(`parent = ${ecuKey} ORDER BY key ASC`, [SYNC_PROPERTY])
  const blocks = children.filter((issue) =>
    issue.fields.issuetype?.name === options.blockIssueType && parseSyncProperty(issue.properties?.[SYNC_PROPERTY]) !== null)
  const results: EcuFieldBackfill[] = []

  for (const block of ids.length ? blocks : []) {
    const entry: EcuFieldBackfill = { key: block.key, summary: block.fields.summary ?? '', fields: [], ok: true }

    try {
      const current = await api.getIssue(block.key, [], ids)
      if (!current) throw new Error('Block is no longer visible.')

      const missing = Object.fromEntries(ids
        .filter((id) => {
          const blockValue = toWritableFieldValue(current.fields[id])
          const ecuValue = inherited.values[id]

          return replace.has(inherited.names[id].toLowerCase())
            ? JSON.stringify(isEmptyFieldValue(blockValue) ? null : blockValue) !== JSON.stringify(ecuValue)
            : isEmptyFieldValue(blockValue) && !isEmptyFieldValue(ecuValue)
        })
        .map((id) => [id, inherited.values[id]]))

      entry.fields = Object.keys(missing).map((id) => inherited.names[id])
      if (options.apply && entry.fields.length) await api.editIssue(block.key, missing)
    } catch (error) {
      entry.ok = false
      entry.error = errorMessage(error)
    }

    results.push(entry)
  }

  return { warnings: inherited.warnings, blocks: results }
}

async function createEcuTicket(
  api: JiraApi,
  plan: JiraTicketPlan,
  options: SyncOptions,
  now: () => Date,
  decision?: ApplyDecision,
) {
  const summary = decision?.choice === 'merge' ? decision.summary! : plan.ecu.summary
  const description =
    decision?.choice === 'merge' ? decision.description! : ecuWikiDescription(plan)
  const hash =
    decision?.choice === 'merge'
      ? mergedContentHash(summary, description)
      : ecuContentHash(plan)
  const fields: Record<string, unknown> = {
    project: { key: plan.options.projectKey },
    issuetype: { name: plan.ecu.issueType },
    summary,
    description,
    labels: ['ib1', `ecu-${plan.ecu.ecuId}`, ...plan.options.extraLabels],
  }

  if (options.vehicleKey) {
    fields.parent = { key: options.vehicleKey }
  }

  const jiraFields = await api.getFields()
  const fieldId = (name: string) =>
    jiraFields.find((field) => field.name.toLowerCase() === name.toLowerCase())?.id

  const diagAddressId = fieldId(options.diagAddressField)
  const diagnosticAddressId = fieldId(options.diagnosticAddressField)

  if (diagAddressId && plan.ecu.fields['Diag Address']) {
    fields[diagAddressId] = plan.ecu.fields['Diag Address']
  }

  if (diagnosticAddressId && plan.ecu.fields['Diagnostic Address']) {
    fields[diagnosticAddressId] = plan.ecu.fields['Diagnostic Address']
  }

  return api.createIssue(fields, [
    {
      key: SYNC_PROPERTY,
      value: {
        key: `ib1:${plan.ecu.ecuId}:ecu`,
        hash,
        ibName: plan.source.ibName,
        ibVersion: plan.source.version,
        ecuId: plan.ecu.ecuId,
        syncedAt: now().toISOString(),
      } satisfies SyncProperty,
    },
  ])
}

// Uses a workflow transition into the target status when one exists; otherwise labels the ticket so it can be found.
async function moveToStatus(api: JiraApi, key: string, currentStatus: string, target: string, fallbackLabel: string) {
  if (sameName(currentStatus, target)) {
    return `already ${currentStatus}`
  }

  const transition = (await api.getTransitions(key)).find(
    (candidate) => sameName(candidate.to.name, target) || sameName(candidate.name, target),
  )

  if (transition) {
    await api.transitionIssue(key, transition.id)

    return `${currentStatus || '?'} → ${transition.to.name}`
  }

  await api.editIssue(key, {}, [fallbackLabel])

  return `no transition from ${currentStatus || '?'} to ${target}; labeled ${fallbackLabel}`
}

// Content hash over everything the tool owns, minus the document version/date so unchanged steps are not reopened.
export function ticketContentHash(ticket: PlannedTicket): string {
  const stableSections: DescriptionSection[] = ticket.sections.map((section) =>
    section.kind === 'fields' && section.title === 'IB1 source'
      ? { ...section, rows: section.rows.filter(([key]) => key !== 'IB1 document' && key !== 'Release date') }
      : section,
  )

  return cyrb53(
    JSON.stringify({
      summary: ticket.summary,
      issueType: ticket.issueType,
      labels: [...ticket.labels].sort(),
      sections: stableSections,
    }),
  )
}

export function compareVersions(first: string, second: string): number {
  const firstParts = first.split(/[._-]/).map((part) => Number.parseInt(part, 10) || 0)
  const secondParts = second.split(/[._-]/).map((part) => Number.parseInt(part, 10) || 0)

  for (let index = 0; index < Math.max(firstParts.length, secondParts.length); index += 1) {
    const difference = (firstParts[index] ?? 0) - (secondParts[index] ?? 0)

    if (difference) {
      return Math.sign(difference)
    }
  }

  return 0
}

export function formatSyncReport(syncPlan: SyncPlan, result?: SyncResult): string {
  const { plan } = syncPlan
  const count = (type: SyncActionType, held = false) =>
    syncPlan.actions.filter((action) => action.type === type && Boolean(action.held) === held).length
  const lines = [
    `## ${plan.source.ibName} v${plan.source.version} (${plan.source.fileName})`,
    '',
    `- ECU ${plan.ecu.ecuId}: ${syncPlan.ecuKey ?? (count('create-ecu') ? 'new ECU ticket' : 'not found')}`,
    `- Planned: ${count('create')} create, ${count('update')} update + reopen, ${count('adopt')} link existing, ${count('remove')} not relevant, ${count('refresh')} version refresh, ${count('unchanged')} unchanged${count('update-ecu') ? ', ECU ticket description refreshed' : ''}`,
  ]
  const held = syncPlan.actions.filter((action) => action.held)

  if (plan.manualReview.length) {
    lines.push(`- Manual review: ${plan.manualReview.length} item(s) for other ECUs or shared blocks are not handled for ECU ${plan.ecu.ecuId}; export the sheet with npm run jira:plan -- <IB1.xml> --format review`)
  }

  if (syncPlan.blockers.length) {
    lines.push('', '**Blocked — nothing will be written for this file:**', ...syncPlan.blockers.map((blocker) => `- ${blocker}`))
  }

  if (held.length) {
    lines.push('', '**Held for review:**', ...held.map((action) => `- ${action.type} ${action.issueKey ?? ''} "${action.summary}": ${action.held}`))
  }

  syncPlan.notes.forEach((note) => lines.push(`- Note: ${note}`))

  const changes = syncPlan.actions.filter((action) => !action.held && LISTED_TYPES.includes(action.type))

  if (changes.length && !syncPlan.blockers.length) {
    lines.push(
      '',
      result ? '**Applied:**' : '**Would apply (dry run, pass --apply):**',
      ...(result
        ? result.outcomes.map(
            (outcome) =>
              `- ${outcome.ok ? 'OK ' : 'FAILED '}${outcome.type} ${outcome.issueKey ?? ''} "${outcome.summary}"${outcome.detail ? ` (${outcome.detail})` : ''}${outcome.error ? ` — ${outcome.error}` : ''}`,
          )
        : changes.map(
            (action) => `- ${action.type} ${action.issueKey ?? ''} "${action.summary}"${action.reason ? ` (${action.reason})` : ''}`,
          )),
    )
  }

  return lines.join('\n')
}

function looksLikeTicket(summary: string, ticket: PlannedTicket): boolean {
  const target = normalizeName(summary)
  const names =
    ticket.kind === 'block'
      ? [ticket.summary, ticket.fields.Block, ticket.fields['Block (original name)']]
      : [ticket.summary, ticket.fields.Step]

  return names.some((name) => name && normalizeName(name) === target)
}

function looksLikeBlockOrStep(summary: string, ticket: PlannedTicket): boolean {
  const target = normalizeName(summary)

  return [ticket.fields.Block, ticket.fields['Block (original name)'], ticket.fields.Step].some(
    (name) => name && normalizeName(name) === target,
  )
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function sameName(first: string, second: string): boolean {
  return first.trim().toLowerCase() === second.trim().toLowerCase()
}

function toCandidate(issue: JiraIssueRef) {
  return {
    key: issue.key,
    summary: issue.fields.summary ?? '',
    description: issue.fields.description,
    property: parseSyncProperty(issue.properties?.[SYNC_PROPERTY]),
  }
}

export function ecuContentHash(plan: JiraTicketPlan): string {
  return cyrb53(JSON.stringify({ summary: plan.ecu.summary, sections: plan.ecu.sections }))
}

function mergedContentHash(summary: string, description: string) {
  return cyrb53(JSON.stringify({ summary, description }))
}

function toExistingChild(issue: JiraIssueRef, parentKey: string): ExistingChild {
  return {
    key: issue.key,
    parentKey,
    summary: issue.fields.summary ?? '',
    description: issue.fields.description,
    status: issue.fields.status?.name ?? '',
    issueType: issue.fields.issuetype?.name ?? '',
    labels: issue.fields.labels ?? [],
    property: parseSyncProperty(issue.properties?.[SYNC_PROPERTY]),
  }
}

function parseSyncProperty(value: unknown): SyncProperty | null {
  if (!value || typeof value !== 'object') {
    return null
  }

  const candidate = value as Partial<SyncProperty>

  return typeof candidate.key === 'string' && typeof candidate.hash === 'string' && typeof candidate.ibName === 'string'
    ? {
        key: candidate.key,
        hash: candidate.hash,
        ibName: candidate.ibName,
        ibVersion: String(candidate.ibVersion ?? ''),
        ecuId: String(candidate.ecuId ?? ''),
        syncedAt: String(candidate.syncedAt ?? ''),
        ...(candidate.removedIn ? { removedIn: String(candidate.removedIn) } : {}),
      }
    : null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function cyrb53(value: string): string {
  let first = 0xdeadbeef
  let second = 0x41c6ce57

  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)

    first = Math.imul(first ^ code, 2654435761)
    second = Math.imul(second ^ code, 1597334677)
  }

  first = Math.imul(first ^ (first >>> 16), 2246822507) ^ Math.imul(second ^ (second >>> 13), 3266489909)
  second = Math.imul(second ^ (second >>> 16), 2246822507) ^ Math.imul(first ^ (first >>> 13), 3266489909)

  return (4294967296 * (2097151 & second) + (first >>> 0)).toString(16)
}
