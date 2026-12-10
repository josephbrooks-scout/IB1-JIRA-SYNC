import { ticketWikiDescription, toJiraWikiMarkup } from './exporters.ts'
import type { SyncAction, SyncActionType, SyncPlan } from './jiraSync.ts'

export type ReviewChoice = 'accept' | 'keep' | 'merge'

export type ReviewAction = {
  id: string
  type: SyncActionType
  summary: string
  ibKey?: string
  parentIbKey?: string
  issueKey?: string
  reason?: string
  held?: string
  current?: {
    summary: string
    description: string
    status: string
  }
  proposed?: {
    summary: string
    description: string
    issueType?: string
    parent?: string
  }
}

export type ReviewFile = {
  reviewId: string
  file: string
  ibName: string
  version: string
  ecuId: string
  ecuKey: string | null
  blockers: string[]
  notes: string[]
  actions: ReviewAction[]
}

export type SyncReviewReport = {
  schemaVersion: 1
  generatedAt: string
  files: ReviewFile[]
}

export type ReviewedAction = {
  choice: ReviewChoice
  checked: boolean
  summary?: string
  description?: string
}

export type ReviewApprovalFile = {
  schemaVersion: 1
  generatedAt: string
  files: Array<{
    reviewId: string
    actions: Record<string, ReviewedAction>
  }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isReviewAction(value: unknown): value is ReviewAction {
  return isRecord(value) && typeof value.id === 'string' && typeof value.summary === 'string'
    && ['create-ecu', 'update-ecu', 'create', 'update', 'refresh', 'unchanged', 'adopt', 'remove'].includes(String(value.type))
    && ['ibKey', 'parentIbKey', 'issueKey', 'reason', 'held'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.current === undefined || (isRecord(value.current) && typeof value.current.summary === 'string'
      && typeof value.current.description === 'string' && typeof value.current.status === 'string'))
    && (value.proposed === undefined || (isRecord(value.proposed) && typeof value.proposed.summary === 'string'
      && typeof value.proposed.description === 'string'
      && (value.proposed.issueType === undefined || typeof value.proposed.issueType === 'string')
      && (value.proposed.parent === undefined || typeof value.proposed.parent === 'string')))
}

function isReviewFile(value: unknown): value is ReviewFile {
  return isRecord(value) && typeof value.reviewId === 'string' && typeof value.file === 'string'
    && typeof value.ibName === 'string' && typeof value.version === 'string' && typeof value.ecuId === 'string'
    && (value.ecuKey === null || typeof value.ecuKey === 'string')
    && Array.isArray(value.actions) && value.actions.every(isReviewAction)
    && Array.isArray(value.blockers) && value.blockers.every(item => typeof item === 'string')
    && Array.isArray(value.notes) && value.notes.every(item => typeof item === 'string')
}

export function parseReviewReport(json: string): SyncReviewReport {
  const value: unknown = JSON.parse(json)
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.generatedAt !== 'string'
    || !Array.isArray(value.files) || !value.files.every(isReviewFile)) {
    throw new Error('Unsupported or invalid review report. Generate a fresh Jira comparison.')
  }
  return { schemaVersion: 1, generatedAt: value.generatedAt, files: value.files }
}

export function reviewActionId(action: SyncAction, index: number) {
  return `${index}:${action.type}:${action.ticket?.ibKey ?? action.issueKey ?? action.summary}`
}

export function buildReviewFile(syncPlan: SyncPlan, file: string, reviewId: string): ReviewFile {
  const { plan } = syncPlan
  const ecuDescription = toJiraWikiMarkup(plan.ecu.sections, `ib1:${plan.ecu.ecuId}:ecu`)

  return {
    reviewId,
    file,
    ibName: plan.source.ibName,
    version: plan.source.version,
    ecuId: plan.ecu.ecuId,
    ecuKey: syncPlan.ecuKey,
    blockers: syncPlan.blockers,
    notes: syncPlan.notes,
    actions: syncPlan.actions.map((action, index) => {
      const ticket = action.ticket
      const isEcuAction = action.type === 'create-ecu' || action.type === 'update-ecu'

      return {
        id: reviewActionId(action, index),
        type: action.type,
        summary: action.summary,
        ...(ticket ? { ibKey: ticket.ibKey } : {}),
        ...(ticket?.parentIbKey ? { parentIbKey: ticket.parentIbKey } : {}),
        ...(action.issueKey ? { issueKey: action.issueKey } : {}),
        ...(action.reason ? { reason: action.reason } : {}),
        ...(action.held ? { held: action.held } : {}),
        ...(action.current
          ? {
              current: {
                summary: action.current.summary,
                description: descriptionText(action.current.description),
                status: action.current.status,
              },
            }
          : {}),
        ...((ticket || isEcuAction)
          ? {
              proposed: {
                summary: ticket?.summary ?? plan.ecu.summary,
                description: ticket
                  ? ticketWikiDescription(ticket)
                  : isEcuAction
                    ? ecuDescription
                    : '',
                ...(ticket
                  ? {
                      issueType: ticket.issueType,
                      parent: ticket.parentIbKey
                        ? plan.tickets.find((parent) => parent.ibKey === ticket.parentIbKey)?.summary ?? ''
                        : syncPlan.ecuKey ?? `New ${plan.ecu.issueType}: ${plan.ecu.summary}`,
                    }
                  : {}),
              },
            }
          : {}),
      }
    }),
  }
}

export function validateReviewApproval(
  review: ReviewFile,
  approval: { reviewId: string; actions: unknown } | undefined,
): { decisions: Record<string, ReviewedAction> | null; errors: string[] } {
  if (!approval || approval.reviewId !== review.reviewId) {
    return {
      decisions: null,
      errors: ['Approval file does not match this Jira/source snapshot. Generate a fresh report and review it again.'],
    }
  }

  if (!isDecisionMap(approval.actions)) {
    return { decisions: null, errors: ['Approval file has invalid action decisions.'] }
  }

  const errors: string[] = []
  const expected = review.actions.filter((action) => action.type !== 'unchanged')
  const expectedIds = new Set(expected.map((action) => action.id))
  const suppliedIds = new Set(Object.keys(approval.actions))

  for (const action of expected) {
    const decision = approval.actions[action.id]

    if (!decision || decision.checked !== true) {
      errors.push(`"${action.summary}" has not been explicitly reviewed and checked off.`)
      continue
    }

    if (!['accept', 'keep', 'merge'].includes(decision.choice)) {
      errors.push(`"${action.summary}" has an invalid review choice.`)
    } else if (action.held && decision.choice !== 'keep' && action.type !== 'remove') {
      errors.push(`"${action.summary}" is held for review; resolve the hold before accepting it.`)
    } else if (decision.choice === 'merge' && (!decision.summary?.trim() || !decision.description?.trim())) {
      errors.push(`Merged "${action.summary}" needs a summary and description.`)
    } else if (decision.choice === 'merge' && !['create-ecu', 'update-ecu', 'create', 'update', 'adopt'].includes(action.type)) {
      errors.push(`"${action.summary}" does not support merging.`)
    } else if (decision.summary && decision.summary.length > 255) {
      errors.push(`Summary for "${action.summary}" exceeds Jira's 255 character limit.`)
    } else if (decision.description && decision.description.length > 32_000) {
      errors.push(`Description for "${action.summary}" exceeds Jira's 32,000 character limit.`)
    }
  }

  for (const action of expected) {
    if (!action.parentIbKey) continue
    const parent = review.actions.find((candidate) => candidate.ibKey === action.parentIbKey)
    if (!parent) {
      errors.push(`"${action.summary}" has no matching block action in this review.`)
      continue
    }

    const childDecision = approval.actions[action.id]
    const parentDecision = approval.actions[parent.id]
    if (
      parent.type === 'create' &&
      childDecision?.choice !== 'keep' &&
      (parentDecision?.choice === 'keep' || parentDecision?.checked !== true)
    ) {
      errors.push(`"${action.summary}" cannot be applied unless its block "${parent.summary}" is also accepted or merged.`)
    }
  }

  for (const id of suppliedIds) {
    if (!expectedIds.has(id)) {
      errors.push(`Approval file contains an unknown or unchanged action "${id}".`)
    }
  }

  return { decisions: errors.length ? null : approval.actions, errors }
}

function isDecisionMap(value: unknown): value is Record<string, ReviewedAction> {
  return isRecord(value) && Object.values(value).every(decision =>
    isRecord(decision) && ['accept', 'keep', 'merge'].includes(String(decision.choice))
    && typeof decision.checked === 'boolean'
    && (decision.summary === undefined || typeof decision.summary === 'string')
    && (decision.description === undefined || typeof decision.description === 'string'))
}

function descriptionText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }

  if (!value || typeof value !== 'object') {
    return ''
  }

  const adf = value as { type?: string; text?: string; content?: unknown[] }

  if (adf.type === 'text') {
    return adf.text ?? ''
  }

  if (adf.type === 'hardBreak') {
    return '\n'
  }

  const content = adf.content ?? []
  const children = content.map(descriptionText)

  if (adf.type === 'doc') {
    return children.filter(Boolean).join('\n\n')
  }

  if (adf.type === 'paragraph' || adf.type === 'heading' || adf.type === 'codeBlock') {
    return children.join('').trim()
  }

  if (adf.type === 'tableRow') {
    return children.join(' | ')
  }

  return children.join('')
}
