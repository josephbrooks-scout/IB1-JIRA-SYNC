import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMParser } from '@xmldom/xmldom'
import { buildJiraTicketPlan, type JiraPlanOptions, type XmlNode } from '../src/jira/ib1JiraPlan.ts'
import {
  createJiraRestClient,
  type JiraApi,
  type JiraField,
  type JiraIssueProperty,
  type JiraIssueRef,
  type JiraTransition,
} from '../src/jira/jiraClient.ts'
import {
  applySync,
  backfillEcuFields,
  compareVersions,
  DEFAULT_SYNC_OPTIONS,
  planSync,
  readJiraState,
  SPEC_CHANGED_LABEL,
  SYNC_PROPERTY,
  type ApplyDecision,
  type SyncOptions,
  type SyncProperty,
} from '../src/jira/jiraSync.ts'
import { buildReviewFile, reviewActionId, validateReviewApproval } from '../src/jira/review.ts'

const fixture = readFileSync(new URL('./fixtures/ib1-jira-sample.xml', import.meta.url), 'utf8')

type FakeIssue = {
  key: string
  summary: string
  status: string
  issueType: string
  parent: string
  labels: string[]
  description: string
  fields: Record<string, unknown>
  properties: Record<string, unknown>
  comments: string[]
}

// In-memory Jira with the PRDFSI workflow: no way back to OPEN unless `reopenable` is set.
class FakeJira implements JiraApi {
  issues = new Map<string, FakeIssue>()
  writes = 0
  reopenable = true
  private nextId = 100

  add(issue: Partial<FakeIssue> & { key: string; summary: string }): FakeIssue {
    const full: FakeIssue = {
      status: 'Open',
      issueType: 'Sub-task',
      parent: '',
      labels: [],
      description: '',
      fields: {},
      properties: {},
      comments: [],
      ...issue,
    }

    this.issues.set(full.key, full)

    return full
  }

  children(parent: string) {
    return Array.from(this.issues.values()).filter((issue) => issue.parent === parent)
  }

  private ref(issue: FakeIssue, properties: string[], extraFields: string[] = []): JiraIssueRef {
    return {
      key: issue.key,
      fields: {
        summary: issue.summary,
        description: issue.description,
        status: { name: issue.status },
        labels: issue.labels,
        issuetype: { name: issue.issueType },
        ...Object.fromEntries(extraFields.map((id) => [id, issue.fields[FIELD_NAMES[id]] ?? null])),
      },
      properties: Object.fromEntries(properties.filter((name) => name in issue.properties).map((name) => [name, issue.properties[name]])),
    }
  }

  async searchIssues(jql: string, properties: string[] = []) {
    const parent = /^parent = (\S+)/.exec(jql)?.[1]

    if (parent) {
      return this.children(parent).map((issue) => this.ref(issue, properties))
    }

    const diag = /"Diag Address" ~ "(\w+)"/.exec(jql)?.[1]

    return Array.from(this.issues.values())
      .filter((issue) => issue.issueType === 'Electronic Control Unit' && issue.fields['Diag Address'] === diag)
      .map((issue) => this.ref(issue, properties))
  }

  async getIssue(key: string, properties: string[] = [], extraFields: string[] = []) {
    const issue = this.issues.get(key)

    return issue ? this.ref(issue, properties, extraFields) : null
  }

  async createIssue(fields: Record<string, unknown>, properties: JiraIssueProperty[] = []) {
    this.writes += 1

    const key = `PRDFSI-${this.nextId++}`
    const custom = Object.fromEntries(Object.entries(fields).filter(([id]) => id.startsWith('customfield_')))

    this.add({
      key,
      summary: fields.summary as string,
      issueType: (fields.issuetype as { name: string }).name,
      parent: (fields.parent as { key: string } | undefined)?.key ?? '',
      labels: (fields.labels as string[]) ?? [],
      description: fields.description as string,
      fields: { 'Diag Address': custom.customfield_1 },
      properties: Object.fromEntries(properties.map((property) => [property.key, property.value])),
    })

    return key
  }

  async editIssue(key: string, fields: Record<string, unknown>, labelsToAdd: string[] = []) {
    this.writes += 1

    const issue = this.issues.get(key)!

    for (const [id, value] of Object.entries(fields)) {
      if (id in FIELD_NAMES) issue.fields[FIELD_NAMES[id]] = value
      else Object.assign(issue, { [id]: value })
    }
    issue.labels = Array.from(new Set([...issue.labels, ...labelsToAdd]))
  }

  async setProperty(key: string, propertyKey: string, value: unknown) {
    this.writes += 1
    this.issues.get(key)!.properties[propertyKey] = value
  }

  async getTransitions(key: string): Promise<JiraTransition[]> {
    const issue = this.issues.get(key)!
    const transitions: JiraTransition[] = [
      { id: '91', name: 'Not Relevant', to: { name: 'NOT RELEVANT' } },
      { id: '92', name: 'Blocked', to: { name: 'BLOCKED' } },
    ]

    if (this.reopenable && issue.status !== 'Open') {
      transitions.push({ id: '11', name: 'Spec Changed', to: { name: 'OPEN' } })
    }

    return transitions
  }

  async transitionIssue(key: string, transitionId: string) {
    this.writes += 1

    const names: Record<string, string> = { '91': 'NOT RELEVANT', '92': 'BLOCKED', '11': 'OPEN' }

    this.issues.get(key)!.status = names[transitionId]
  }

  async addComment(key: string, body: string) {
    this.writes += 1
    this.issues.get(key)!.comments.push(body)
  }

  async getFields(): Promise<JiraField[]> {
    return Object.entries(FIELD_NAMES).map(([id, name]) => ({ id, name }))
  }
}

const FIELD_NAMES: Record<string, string> = {
  assignee: 'Assignee',
  customfield_1: 'Diag Address',
  customfield_2: 'Diagnostic Address',
  customfield_3: 'Scout Part No. (Target Part)',
  customfield_4: 'Optioncode',
  customfield_5: 'Main System and System Teams',
  customfield_6: 'Interface Deviation',
  customfield_7: 'PR Number',
}

function makePlan(xml = fixture, options: Partial<JiraPlanOptions> = {}) {
  return buildJiraTicketPlan(
    new DOMParser().parseFromString(xml, 'text/xml') as unknown as XmlNode,
    'sample.xml',
    { granularity: 'step', ...options },
  )
}

const withVersion = (xml: string, version: string) => xml.replace('<IB-1 id="doc-1" version="2.0">', `<IB-1 id="doc-1" version="${version}">`)

async function sync(jira: FakeJira, xml = fixture, syncOptions: Partial<SyncOptions> = {}, planOptions: Partial<JiraPlanOptions> = {}) {
  const options = { ...DEFAULT_SYNC_OPTIONS, ...syncOptions }
  const plan = makePlan(xml, planOptions)
  const syncPlan = planSync(plan, await readJiraState(jira, plan, options), options)
  const result = await applySync(jira, syncPlan, options, () => new Date('2026-10-30T12:00:00Z'))

  return { syncPlan, result }
}

const typesOf = (actions: Array<{ type: string; held?: string }>) =>
  actions.reduce<Record<string, number>>((counts, action) => {
    const name = action.held ? `${action.type} (held)` : action.type

    counts[name] = (counts[name] ?? 0) + 1

    return counts
  }, {})

let jira: FakeJira

beforeEach(() => {
  jira = new FakeJira()
})

describe('IB1 → Jira sync', () => {
  it('blocks when no ECU ticket exists, without writing anything', async () => {
    const { syncPlan, result } = await sync(jira)

    expect(syncPlan.blockers[0]).toMatch(/No ECU ticket found for ECU 0099/)
    expect(result.status).toBe('blocked')
    expect(jira.writes).toBe(0)
  })

  it('creates the ECU ticket and all children with sync properties when allowed', async () => {
    jira.add({ key: 'PRDFSI-35', summary: 'Traveller', issueType: 'Initiative' })
    const { result } = await sync(jira, fixture, { createEcu: true, vehicleKey: 'PRDFSI-35' })
    const ecu = jira.issues.get(result.ecuKey!)!

    expect(result.status).toBe('applied')
    expect(ecu).toMatchObject({ issueType: 'Electronic Control Unit', parent: 'PRDFSI-35', summary: '0099_Test_ECU' })
    expect(ecu.fields['Diag Address']).toBe('0099')
    expect(jira.children(ecu.key)).toHaveLength(7)
    expect(jira.children(ecu.key)[1].properties[SYNC_PROPERTY]).toMatchObject({
      key: 'ib1:0099:step-reset',
      ibVersion: '2.0',
      ibName: '0099_Test_ECU',
    })
    expect(ecu.comments.at(-1)).toContain('7 created')
  })

  it('creates block tickets under the ECU and step subtasks under their block', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })

    const { syncPlan, result } = await sync(jira, fixture, {}, { granularity: 'nested' })
    const blocks = jira.children('PRDFSI-150')
    const resetBlock = blocks.find((issue) => issue.summary === 'ECU Reset')!
    const resetSteps = jira.children(resetBlock.key)

    expect(syncPlan.blockers).toEqual([])
    expect(result.status).toBe('applied')
    expect(blocks.filter((issue) => issue.labels.includes('ib1-block'))).toHaveLength(4)
    expect(blocks.filter((issue) => issue.labels.includes('ib1-step'))).toHaveLength(0)
    expect(resetSteps.map((issue) => issue.summary)).toEqual([
      '[ECU Reset] ECU Reset [1101]',
      '[ECU Reset] Wartezeit',
    ])
    expect(resetSteps.every((issue) => issue.issueType === 'Workaround')).toBe(true)
    expect(resetSteps.every((issue) => issue.labels.includes('ib1-step'))).toBe(true)

    const managedStep = resetSteps[0]
    const writesBeforeMismatch = jira.writes
    managedStep.issueType = 'Commissioning Step'

    const wrongType = await sync(jira, fixture, {}, { granularity: 'nested' })

    expect(wrongType.syncPlan.blockers.join()).toMatch(/requires Workaround/)
    expect(jira.writes).toBe(writesBeforeMismatch)

    managedStep.issueType = 'Workaround'
    managedStep.parent = 'PRDFSI-150'

    const wrongParent = await sync(jira, fixture, {}, { granularity: 'nested' })

    expect(wrongParent.syncPlan.blockers.join()).toMatch(/requires it under/)
    expect(jira.writes).toBe(writesBeforeMismatch)
  })

  it('copies ECU fields to new block tickets only, leaving step sub-tasks and PR Number alone', async () => {
    jira.add({
      key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit',
      fields: {
        'Diag Address': '0099',
        'Scout Part No. (Target Part)': 'SP-123',
        'Main System and System Teams': { self: 'https://x/option/7', value: 'Infotainment', id: '7', child: { value: 'HMI', id: '8' } },
        Optioncode: '',
        'PR Number': 'PR-1',
      },
    })

    const { result } = await sync(jira, fixture, {}, { granularity: 'nested' })
    const blocks = jira.children('PRDFSI-150')
    const steps = blocks.flatMap((block) => jira.children(block.key))

    expect(result.status).toBe('applied')
    expect(blocks.every((block) => block.fields['Scout Part No. (Target Part)'] === 'SP-123'
      && block.fields['Diag Address'] === '0099'
      && JSON.stringify(block.fields['Main System and System Teams']) === JSON.stringify({ id: '7', child: { id: '8' } })
      && !('Optioncode' in block.fields) && !('PR Number' in block.fields))).toBe(true)
    expect(steps.length).toBeGreaterThan(0)
    expect(steps.every((step) => !('Scout Part No. (Target Part)' in step.fields))).toBe(true)
    expect(result.outcomes.find((outcome) => outcome.issueKey === blocks[0].key)?.detail)
      .toMatch(/^copied from ECU: Assignee \(none\), Scout Part No\. \(Target Part\), Main System and System Teams, Diag Address(;|$)/)
  })

  it('gives new blocks the ECU assignee instead of the Jira default, or none when the ECU is unassigned', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099', Assignee: { accountId: 'lohit', displayName: 'Lohit' } } })
    jira.add({ key: 'PRDFSI-160', summary: 'Other ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0098' } })
    const createIssue = jira.createIssue.bind(jira)
    jira.createIssue = async (fields, properties) => {
      const key = await createIssue(fields, properties)
      jira.issues.get(key)!.fields.Assignee = { accountId: 'project-default' }
      return key
    }

    await sync(jira, fixture, {}, { granularity: 'nested' })
    await sync(jira, fixture.replaceAll('0099', '0098'), {}, { granularity: 'nested' })

    const assignees = (ecuKey: string) => jira.children(ecuKey).map((block) => block.fields.Assignee)

    expect(assignees('PRDFSI-150').length).toBeGreaterThan(0)
    expect(assignees('PRDFSI-150').every((assignee) => JSON.stringify(assignee) === '{"accountId":"lohit"}')).toBe(true)
    expect(assignees('PRDFSI-160').length).toBeGreaterThan(0)
    expect(assignees('PRDFSI-160').every((assignee) => assignee === null)).toBe(true)
  })

  it('replaces a differing block assignee only when asked', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { Assignee: { accountId: 'lohit' } } })
    jira.add({ key: 'PRDFSI-151', summary: 'Block', issueType: 'Commissioning Step', parent: 'PRDFSI-150', properties: { [SYNC_PROPERTY]: { key: 'ib1:0099:block-a', hash: 'h', ibName: 'n', ibVersion: '1', ecuId: '0099', syncedAt: '' } }, fields: { Assignee: { accountId: 'project-default', displayName: 'Default' } } })
    const options = { fieldNames: ['Assignee'], blockIssueType: 'Commissioning Step', apply: true }

    expect((await backfillEcuFields(jira, 'PRDFSI-150', options)).blocks[0].fields).toEqual([])
    expect((await backfillEcuFields(jira, 'PRDFSI-150', { ...options, replaceFields: ['Assignee'] })).blocks[0].fields).toEqual(['Assignee'])
    expect(jira.issues.get('PRDFSI-151')!.fields.Assignee).toEqual({ accountId: 'lohit' })
  })

  it('keeps the created block and reports it when copying ECU fields fails', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })
    jira.editIssue = async () => { throw new Error('Field customfield_1 is not on the edit screen') }

    const { result } = await sync(jira, fixture, {}, { granularity: 'nested' })
    const block = result.outcomes.find((outcome) => outcome.type === 'create' && jira.issues.get(outcome.issueKey!)?.parent === 'PRDFSI-150')!

    expect(result.status).toBe('applied')
    expect(block.ok).toBe(true)
    expect(block.detail).toMatch(/created, but ECU fields were not copied: .*not on the edit screen/)
  })

  it('backfills only empty ECU fields on existing IB1 block tickets, and only when applying', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Scout Part No. (Target Part)': 'SP-123', Optioncode: 'X1' } })
    jira.add({ key: 'PRDFSI-151', summary: 'Tool block', issueType: 'Commissioning Step', parent: 'PRDFSI-150', properties: { [SYNC_PROPERTY]: { key: 'ib1:0099:block-a', hash: 'h', ibName: 'n', ibVersion: '1', ecuId: '0099', syncedAt: '' } }, fields: { Optioncode: 'KEEP' } })
    jira.add({ key: 'PRDFSI-152', summary: 'Hand-made', issueType: 'Commissioning Step', parent: 'PRDFSI-150' })
    const options = { fieldNames: ['Scout Part No. (Target Part)', 'Optioncode', 'Missing Field'], blockIssueType: 'Commissioning Step' }

    const dryRun = await backfillEcuFields(jira, 'PRDFSI-150', { ...options, apply: false })

    expect(dryRun.warnings).toEqual(['Jira has no field named "Missing Field"'])
    expect(dryRun.blocks).toEqual([{ key: 'PRDFSI-151', summary: 'Tool block', fields: ['Scout Part No. (Target Part)'], ok: true }])
    expect(jira.writes).toBe(0)

    await backfillEcuFields(jira, 'PRDFSI-150', { ...options, apply: true })

    expect(jira.issues.get('PRDFSI-151')!.fields).toEqual({ Optioncode: 'KEEP', 'Scout Part No. (Target Part)': 'SP-123' })
    expect(jira.issues.get('PRDFSI-152')!.fields).toEqual({})
  })

  it('blocks a mistyped --vehicle before writing anything', async () => {
    const { syncPlan, result } = await sync(jira, fixture, { createEcu: true, vehicleKey: 'TEST-KEY' })

    expect(syncPlan.blockers.join()).toMatch(/Vehicle ticket TEST-KEY \(--vehicle\) was not found/)
    expect(result.status).toBe('blocked')
    expect(jira.writes).toBe(0)
  })

  it('keeps a tool-created ECU description current, but never edits a hand-made ECU ticket', async () => {
    const { result } = await sync(jira, fixture, { createEcu: true })
    const ecu = jira.issues.get(result.ecuKey!)!

    expect((await sync(jira)).syncPlan.actions.some((action) => action.type === 'update-ecu')).toBe(false)

    const { syncPlan } = await sync(jira, withVersion(fixture, '2.1'))

    expect(typesOf(syncPlan.actions)).toEqual({ 'update-ecu': 1, refresh: 7 })
    expect(ecu.description).toContain('2.1')
    expect((ecu.properties[SYNC_PROPERTY] as SyncProperty).ibVersion).toBe('2.1')
    expect(ecu.comments).toHaveLength(1)

    const manual = jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', description: 'hand-made' })

    await sync(jira, withVersion(fixture, '2.2'), { parentKey: 'PRDFSI-150' })
    expect(manual.description).toBe('hand-made')
  })

  it('finds the existing ECU by Diag Address and is idempotent on re-run', async () => {
    jira.add({
      key: 'PRDFSI-150',
      summary: '0099 ECU Canonical Name',
      issueType: 'Electronic Control Unit',
      fields: { 'Diag Address': '0099' },
    })
    await sync(jira)

    expect(jira.children('PRDFSI-150').every((issue) => issue.description.includes('*ECU name:* 0099 ECU Canonical Name'))).toBe(
      true,
    )

    const writesAfterFirstRun = jira.writes
    const { syncPlan, result } = await sync(jira)

    expect(typesOf(syncPlan.actions)).toEqual({ unchanged: 7 })
    expect(result.outcomes).toEqual([])
    expect(jira.writes).toBe(writesAfterFirstRun)
  })

  it('exports before-and-after review content and requires a check-off for every change', async () => {
    jira.add({
      key: 'PRDFSI-150',
      summary: '0099 ECU',
      issueType: 'Electronic Control Unit',
      fields: { 'Diag Address': '0099' },
    })
    const options = { ...DEFAULT_SYNC_OPTIONS }
    const plan = makePlan(fixture, { granularity: 'block' })
    const syncPlan = planSync(plan, await readJiraState(jira, plan, options), options)
    const review = buildReviewFile(syncPlan, 'sample.xml', 'review-1')

    expect(review.actions).toHaveLength(4)
    expect(review.actions[0].proposed?.description).toContain('Block description')
    expect(validateReviewApproval(review, { reviewId: 'review-1', actions: {} }).errors).toHaveLength(4)
    expect(review.actions[0].id).toBe(reviewActionId(syncPlan.actions[0], 0))
  })

  it('requires an accepted new block before approving its new step subtasks', async () => {
    jira.add({
      key: 'PRDFSI-150',
      summary: '0099 ECU',
      issueType: 'Electronic Control Unit',
      fields: { 'Diag Address': '0099' },
    })
    const options = { ...DEFAULT_SYNC_OPTIONS }
    const plan = makePlan(fixture, { granularity: 'nested' })
    const syncPlan = planSync(plan, await readJiraState(jira, plan, options), options)
    const review = buildReviewFile(syncPlan, 'sample.xml', 'review-nested')
    const actions: Record<string, { choice: 'accept' | 'keep' | 'merge'; checked: boolean }> = Object.fromEntries(
      review.actions.map((action) => [action.id, { choice: 'accept' as const, checked: true }]),
    )
    const firstStep = review.actions.find((action) => action.parentIbKey)!
    const firstBlock = review.actions.find((action) => action.ibKey === firstStep.parentIbKey)!
    actions[firstBlock.id] = { choice: 'keep', checked: true }

    expect(validateReviewApproval(review, { reviewId: 'review-nested', actions }).errors.join()).toMatch(/cannot be applied unless its block/)

    actions[firstBlock.id] = { choice: 'accept', checked: true }
    expect(validateReviewApproval(review, { reviewId: 'review-nested', actions }).errors).toEqual([])
  })

  it('applies only checked actions and uses the manually merged content', async () => {
    jira.add({
      key: 'PRDFSI-150',
      summary: 'ECU',
      issueType: 'Electronic Control Unit',
      fields: { 'Diag Address': '0099' },
    })
    const options = { ...DEFAULT_SYNC_OPTIONS }
    const plan = makePlan(fixture, { granularity: 'block' })
    const syncPlan = planSync(plan, await readJiraState(jira, plan, options), options)
    const firstAction = syncPlan.actions[0]
    const decisions: Record<string, ApplyDecision> = Object.fromEntries(
      syncPlan.actions.map((action, index) => [
        reviewActionId(action, index),
        { choice: 'keep' as const, checked: true },
      ]),
    )
    decisions[reviewActionId(firstAction, 0)] = {
      choice: 'merge',
      checked: true,
      summary: 'Reviewed title',
      description: 'Merged Jira description',
    }

    const result = await applySync(jira, syncPlan, options, () => new Date('2026-10-30T12:00:00Z'), decisions)
    const children = jira.children('PRDFSI-150')

    expect(result.status).toBe('applied')
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({ summary: 'Reviewed title', description: 'Merged Jira description' })
    expect((children[0].properties[SYNC_PROPERTY] as SyncProperty).hash).not.toBe(firstAction.hash)
  })

  it('updates and reopens only changed tickets on a new version; others get a quiet version refresh', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })
    await sync(jira)

    const resetTicket = jira.children('PRDFSI-150').find((issue) => issue.summary.includes('ECU Reset [1101]'))!

    resetTicket.status = 'TESTING COMPLETE'

    const changed = withVersion(fixture, '2.1').replace('<DESC>Hard reset</DESC>', '<DESC>Hard reset, wait for DoIP</DESC>')
    const { syncPlan, result } = await sync(jira, changed, { parentKey: 'PRDFSI-150' })

    expect(typesOf(syncPlan.actions)).toEqual({ update: 1, refresh: 6 })
    expect(result.status).toBe('applied')
    expect(resetTicket.status).toBe('OPEN')
    expect(resetTicket.description).toContain('wait for DoIP')
    expect(resetTicket.comments[0]).toContain('IB1 spec changed in *0099_Test_ECU v2.1*')
    expect((resetTicket.properties[SYNC_PROPERTY] as SyncProperty).ibVersion).toBe('2.1')
    expect(jira.children('PRDFSI-150').every((issue) => (issue.properties[SYNC_PROPERTY] as SyncProperty).ibVersion === '2.1')).toBe(true)
  })

  it('labels the ticket when the workflow has no transition back to OPEN', async () => {
    jira.reopenable = false
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })
    await sync(jira)

    const resetTicket = jira.children('PRDFSI-150').find((issue) => issue.summary.includes('ECU Reset [1101]'))!

    resetTicket.status = 'ACCEPTANCE'

    const { result } = await sync(jira, withVersion(fixture, '2.1').replace('Hard reset', 'Soft reset'))

    expect(resetTicket.status).toBe('ACCEPTANCE')
    expect(resetTicket.labels).toContain(SPEC_CHANGED_LABEL)
    expect(result.outcomes.find((outcome) => outcome.type === 'update')?.detail).toMatch(/no transition/)
  })

  it('holds removals for review, and moves them to NOT RELEVANT only when allowed', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })
    await sync(jira)

    const withoutCoding = withVersion(fixture, '2.1').replace(/<SWITCH>[\s\S]*<\/SWITCH>/, '')
    const held = await sync(jira, withoutCoding)
    const codingTicket = jira.children('PRDFSI-150').find((issue) => issue.summary.includes('write coding'))!

    expect(typesOf(held.syncPlan.actions)).toMatchObject({ 'remove (held)': 1 })
    expect(held.result.status).toBe('partial')
    expect(codingTicket.status).toBe('Open')

    const allowed = await sync(jira, withoutCoding, { allowRemovals: true })

    expect(allowed.result.status).toBe('applied')
    expect(codingTicket.status).toBe('NOT RELEVANT')
    expect((codingTicket.properties[SYNC_PROPERTY] as SyncProperty).removedIn).toBe('2.1')

    const { syncPlan } = await sync(jira, withVersion(fixture, '2.2'))

    expect(syncPlan.actions.find((action) => action.issueKey === codingTicket.key)).toMatchObject({ type: 'update' })
  })

  it('does not duplicate hand-made tickets: holds them, or links them with --adopt', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })
    const manual = jira.add({ key: 'PRDFSI-191', summary: 'button_worker_check', issueType: 'Commissioning Step', parent: 'PRDFSI-150', status: 'TESTING COMPLETE' })

    const stepMode = await sync(jira)

    expect(stepMode.syncPlan.blockers.join()).toMatch(/look like IB1 blocks\/steps.*--granularity block/)
    expect(jira.writes).toBe(0)

    const blockHeld = await sync(jira, fixture, {}, { granularity: 'block' })

    expect(typesOf(blockHeld.syncPlan.actions)).toEqual({ create: 3, 'create (held)': 1 })
    expect(jira.children('PRDFSI-150')).toHaveLength(4)

    const adopted = await sync(jira, fixture, { adopt: true }, { granularity: 'block' })

    expect(typesOf(adopted.syncPlan.actions)).toEqual({ unchanged: 3, adopt: 1 })
    expect(manual.status).toBe('TESTING COMPLETE')
    expect(manual.summary).toBe('button_worker_check')
    expect((manual.properties[SYNC_PROPERTY] as SyncProperty).key).toBe('ib1:0099:block-loop')
  })

  it('blocks ambiguous ECUs, older versions, risky plans and mass updates', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })
    jira.add({ key: 'PRDFSI-151', summary: 'ECU copy', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })
    expect((await sync(jira)).syncPlan.blockers.join()).toMatch(/Several ECU tickets.*PRDFSI-150, PRDFSI-151/)

    jira.issues.delete('PRDFSI-151')
    await sync(jira, withVersion(fixture, '3.0'))
    expect((await sync(jira, withVersion(fixture, '2.9'))).syncPlan.blockers.join()).toMatch(/this file is older/)

    const missingIds = fixture.replace('<STEP id="step-code">', '<STEP>')

    expect((await sync(jira, withVersion(missingIds, '3.1'))).syncPlan.blockers.join()).toMatch(/no id attribute/)

    const everythingChanged = withVersion(fixture, '3.2').replace(/<NAME>(?!0099_Test_ECU)/g, '<NAME>New ')
    const mass = await sync(jira, everythingChanged, { maxUpdates: 2, ignoreUnmanaged: true })

    expect(mass.syncPlan.blockers.join()).toMatch(/above the limit of 2/)
    expect(mass.result.status).toBe('blocked')
  })

  it('leaves tickets from other IB1 documents for the same ECU untouched', async () => {
    jira.add({ key: 'PRDFSI-150', summary: 'ECU', issueType: 'Electronic Control Unit', fields: { 'Diag Address': '0099' } })
    jira.add({
      key: 'PRDFSI-300',
      summary: 'other doc step',
      parent: 'PRDFSI-150',
      properties: {
        [SYNC_PROPERTY]: { key: 'ib1:0099:step-reset', hash: 'x', ibName: '0099_Other_Doc', ibVersion: '9', ecuId: '0099', syncedAt: '' },
      },
    })

    const { syncPlan } = await sync(jira)

    expect(syncPlan.notes.join()).toMatch(/another IB1 document \("0099_Other_Doc"\)/)
    expect(typesOf(syncPlan.actions)).toEqual({ create: 7 })
  })

  it('compares versions numerically', () => {
    expect(compareVersions('9.10', '9.9')).toBe(1)
    expect(compareVersions('1.0', '1')).toBe(0)
    expect(compareVersions('2.0', '10.0')).toBe(-1)
  })
})

describe('Jira REST client', () => {
  it('bounds every request and rejects redirects, including CLI requests', async () => {
    const fakeFetch = vi.fn<typeof fetch>(async () => Response.json({ key: 'A-1', fields: {} }))
    const client = createJiraRestClient({ baseUrl: 'https://x', email: 'e', apiToken: 't' }, fakeFetch)
    await client.getIssue('A-1')
    expect(fakeFetch.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
    expect(fakeFetch.mock.calls[0][1]?.redirect).toBe('error')
  })

  it('stops repeated pagination tokens instead of hanging or returning duplicate results', async () => {
    const fakeFetch = vi.fn<typeof fetch>(async () => Response.json({
      issues: [{ key: 'A-1', fields: {} }], nextPageToken: 'repeated',
    }))
    const client = createJiraRestClient({ baseUrl: 'https://x', email: 'e', apiToken: 't' }, fakeFetch)
    await expect(client.searchIssues('parent = A-0')).rejects.toThrow('repeated a pagination token')
    expect(fakeFetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    null,
    {},
    { issues: [{ key: 'A-1' }] },
    { issues: [], nextPageToken: 1 },
    { issues: [], isLast: false },
  ])('rejects invalid or incomplete Jira search pages: %j', async page => {
    const fakeFetch = vi.fn<typeof fetch>(async () => Response.json(page))
    const client = createJiraRestClient({ baseUrl: 'https://x', email: 'e', apiToken: 't' }, fakeFetch)
    await expect(client.searchIssues('parent = A-0')).rejects.toThrow('invalid or incomplete page')
  })

  it('does not retry a potentially successful create after a server failure', async () => {
    const fakeFetch = vi.fn<typeof fetch>(async () => Response.json({ errorMessages: ['Server failure'] }, { status: 503 }))
    const client = createJiraRestClient({ baseUrl: 'https://x', email: 'e', apiToken: 't' }, fakeFetch)
    await expect(client.createIssue({ summary: 'New block' })).rejects.toThrow(/503/)
    expect(fakeFetch).toHaveBeenCalledTimes(1)
  })

  it('authenticates, paginates search results and retries on rate limiting', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const responses = [
      new Response('', { status: 429, headers: { 'Retry-After': '0.001' } }),
      Response.json({ issues: [{ key: 'A-1', fields: {} }], nextPageToken: 'next' }),
      Response.json({ issues: [{ key: 'A-2', fields: {} }] }),
    ]
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })

      return responses.shift()!
    }) as unknown as typeof fetch
    const client = createJiraRestClient({ baseUrl: 'https://x.atlassian.net/', email: 'a@b.c', apiToken: 't' }, fakeFetch)

    const issues = await client.searchIssues('parent = A-0', [SYNC_PROPERTY])

    expect(issues.map((issue) => issue.key)).toEqual(['A-1', 'A-2'])
    expect(calls).toHaveLength(3)
    expect(calls[0].url).toBe('https://x.atlassian.net/rest/api/3/search/jql')
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Basic ${btoa('a@b.c:t')}`)
    expect(JSON.parse(calls[2].init.body as string)).toMatchObject({ nextPageToken: 'next', properties: [SYNC_PROPERTY] })
  })

  it('returns null for missing issues and reports Jira error messages', async () => {
    const fakeFetch = (async (url: string) =>
      url.includes('/issue/MISSING')
        ? Response.json({ errorMessages: ['Issue does not exist'] }, { status: 404 })
        : Response.json({ errors: { summary: 'Field required' } }, { status: 400 })) as unknown as typeof fetch
    const client = createJiraRestClient({ baseUrl: 'https://x', email: 'e', apiToken: 't' }, fakeFetch)

    expect(await client.getIssue('MISSING')).toBeNull()
    await expect(client.createIssue({})).rejects.toThrow(/400.*summary: Field required/)
  })

  it('edits with normal notifications when the account may not suppress them', async () => {
    const urls: string[] = []
    const fakeFetch = (async (url: string) => {
      urls.push(url)
      return url.includes('notifyUsers=false')
        ? Response.json({ errorMessages: ['To discard the user notification either admin or project admin permissions are required.'] }, { status: 403 })
        : new Response(null, { status: 204 })
    }) as unknown as typeof fetch
    const client = createJiraRestClient({ baseUrl: 'https://x', email: 'e', apiToken: 't' }, fakeFetch)

    await client.editIssue('A-1', { customfield_3: 'SP-123' })

    expect(urls).toEqual(['https://x/rest/api/2/issue/A-1?notifyUsers=false', 'https://x/rest/api/2/issue/A-1'])
  })
})
