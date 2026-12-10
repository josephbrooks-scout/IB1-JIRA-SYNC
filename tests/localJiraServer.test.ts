import { afterEach, describe, expect, it, vi } from 'vitest'
import { request as httpRequest, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { DOMParser } from '@xmldom/xmldom'
import { CALLBACK_URL, createLocalJiraServer, LOCAL_ORIGIN, readTravellerHierarchy } from '../scripts/localJiraServer.ts'
import { createJiraRestClient, type JiraIssueRef } from '../src/jira/jiraClient.ts'
import { buildJiraTicketPlan, DEFAULT_JIRA_PLAN_OPTIONS } from '../src/jira/ib1JiraPlan.ts'
import { DEFAULT_SYNC_OPTIONS, planSync, SYNC_PROPERTY } from '../src/jira/jiraSync.ts'
import { parseReviewReport, type ReviewFile, type ReviewedAction } from '../src/jira/review.ts'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  })))
})

const issue = (key: string, parent?: string): JiraIssueRef => ({
  key, fields: { summary: key, ...(parent ? { parent: { key: parent } } : {}) },
})

async function setup(fetchImpl: typeof fetch = vi.fn(), now: () => number = Date.now, token = false, allowWrites = false) {
  const server = createLocalJiraServer({
    ...(token
      ? { tokenConnection: { baseUrl: 'https://scoutmotors.atlassian.net', email: 'test@example.com', apiToken: 'private-test-token' } }
      : { clientId: 'test-client', clientSecret: 'test-secret' }),
    distPath: '/nonexistent/ib1-dist',
    fetchImpl, now, reportError: vi.fn(), allowWrites,
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP address')
  const request = (path: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
    const headers = new Headers({ Host: new URL(LOCAL_ORIGIN).host })
    new Headers(init.headers).forEach((value, key) => headers.set(key, value))
    const req = httpRequest(`http://127.0.0.1:${address.port}${path}`, {
      method: init.method ?? 'GET', headers: Object.fromEntries(headers),
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        const responseHeaders = new Headers()
        for (const [key, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) value.forEach(item => responseHeaders.append(key, item))
          else if (value !== undefined) responseHeaders.set(key, value)
        }
        resolve(new Response(Buffer.concat(chunks).toString(), { status: response.statusCode, headers: responseHeaders }))
      })
    })
    req.on('error', reject)
    req.end(typeof init.body === 'string' ? init.body : undefined)
  })
  return { request }
}

async function login(request: Awaited<ReturnType<typeof setup>>['request']) {
  const response = await request('/auth/login')
  expect(response.status).toBe(302)
  const location = new URL(response.headers.get('location') ?? '')
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  if (!cookie) throw new Error('Missing session cookie')
  expect(location.origin).toBe('https://auth.atlassian.com')
  expect(location.searchParams.get('redirect_uri')).toBe(CALLBACK_URL)
  expect(location.searchParams.get('scope')).toBe('read:jira-work')
  expect(response.headers.get('set-cookie')).toContain('HttpOnly; SameSite=Lax')
  return { cookie, state: location.searchParams.get('state') }
}

function mockAtlassian() {
  return vi.fn<typeof fetch>(async (input) => {
    const url = String(input)
    if (url === 'https://auth.atlassian.com/oauth/token') {
      return Response.json({ access_token: 'private-test-token', expires_in: 3600 })
    }
    if (url.endsWith('/accessible-resources')) {
      return Response.json([{ id: 'test-cloud', url: 'https://scoutmotors.atlassian.net', scopes: ['read:jira-work'] }])
    }
    if (url.includes('/issue/PRDFSI-35?')) return Response.json(issue('PRDFSI-35'))
    if (url.endsWith('/search/jql')) return Response.json({ issues: [] })
    throw new Error('Unexpected mocked endpoint')
  })
}

const xml = readFileSync(new URL('./fixtures/ib1-jira-sample.xml', import.meta.url), 'utf8')
const comparisonOptions = { ...DEFAULT_JIRA_PLAN_OPTIONS, granularity: 'nested' as const, ecuIssueKey: 'PRDFSI-90' }
const comparisonInput = { xml, fileName: 'sample.xml', options: comparisonOptions }
const ecu: JiraIssueRef = {
  key: 'PRDFSI-90',
  fields: { summary: '0099_Test_ECU', issuetype: { name: 'Electronic Control Unit' }, parent: { key: 'PRDFSI-35' } },
}

function comparisonAtlassian(children: JiraIssueRef[] = []) {
  const oauth = mockAtlassian()
  const issues = [issue('PRDFSI-35'), ecu, ...children]
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/rest/api/3/myself') return Response.json({ active: true })
    if (url.pathname === '/oauth/token' || url.pathname.endsWith('/accessible-resources')) return oauth(input, init)
    if (url.pathname.endsWith('/search/jql')) {
      const { jql } = JSON.parse(String(init?.body)) as { jql: string }
      const parents = /parent in \(([^)]+)\)/.exec(jql)?.[1].split(',')
        ?? [/parent = (PRDFSI-\d+)/.exec(jql)?.[1]]
      return Response.json({ issues: issues.filter(item => parents.includes(item.fields.parent?.key)) })
    }
    const key = /\/issue\/(PRDFSI-\d+)$/.exec(url.pathname)?.[1]
    const found = issues.find(item => item.key === key)
    if (found) return Response.json(found)
    throw new Error(`Unexpected mocked Jira request: ${init?.method} ${url.pathname}`)
  })
}

async function connect(request: Awaited<ReturnType<typeof setup>>['request']) {
  const { cookie, state } = await login(request)
  const callback = await request(`/auth/callback?state=${state}&code=code`, { headers: { Cookie: cookie } })
  expect(callback.status).toBe(303)
  return callback.headers.get('set-cookie')?.split(';')[0] ?? ''
}

function compareRequest(cookie: string, value: unknown = comparisonInput): RequestInit {
  return {
    method: 'POST',
    headers: { Origin: LOCAL_ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  }
}

function writableAtlassian(children: JiraIssueRef[] = []) {
  let nextKey = 200
  const writes: Array<{ method: string; path: string; body: Record<string, unknown> }> = []
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.pathname.endsWith('/transitions')) return Response.json({ transitions: [] })
    if (method === 'GET' || url.pathname.endsWith('/search/jql')) {
      return comparisonAtlassian(children)(input, init)
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    writes.push({ method, path: url.pathname, body })
    if (url.pathname === '/rest/api/2/issue' && method === 'POST') {
      const key = `PRDFSI-${nextKey++}`
      const properties = body.properties as Array<{ key: string; value: unknown }>
      children.push({
        key,
        fields: { ...(body.fields as JiraIssueRef['fields']), status: { name: 'Open' } },
        properties: Object.fromEntries(properties.map(property => [property.key, property.value])),
      })
      return Response.json({ key })
    }
    const key = /\/issue\/(PRDFSI-\d+)/.exec(url.pathname)?.[1]
    const child = children.find(child => child.key === key)
    if (url.pathname.endsWith('/comment')) return Response.json({ id: 'comment' })
    if (url.pathname.includes('/properties/') && child) {
      child.properties = { ...child.properties, [url.pathname.split('/properties/')[1]]: body }
      return new Response(null, { status: 204 })
    }
    if (method === 'PUT' && child) {
      Object.assign(child.fields, body.fields)
      const labels = (body.update as { labels?: Array<{ add: string }> } | undefined)?.labels ?? []
      child.fields.labels = [...new Set([...(child.fields.labels ?? []), ...labels.map(label => label.add)])]
      return new Response(null, { status: 204 })
    }
    throw new Error(`Unexpected mocked write: ${method} ${url.pathname}`)
  })
  return { fetchImpl, writes, children }
}

function decisionsFor(review: ReviewFile): Record<string, ReviewedAction> {
  return Object.fromEntries(review.actions.filter(action => action.type !== 'unchanged')
    .map(action => [action.id, { choice: 'accept', checked: true }]))
}

describe('reviewed browser apply', () => {
  it('keeps writes opt-in and OAuth read only', async () => {
    expect(() => createLocalJiraServer({
      clientId: 'id', clientSecret: 'secret', distPath: '/nonexistent', allowWrites: true,
    })).toThrow('OAuth remains read only')
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    expect(await (await request('/api/jira/session')).json()).toMatchObject({ canApply: true })
    expect((await request('/api/jira/apply', { method: 'POST' })).status).toBe(403)
    expect((await request('/api/jira/apply', compareRequest('', { reviewId: 'unknown', actions: {} }))).status).toBe(409)
    expect(jira.writes).toEqual([])
  })

  it('creates blocks under the selected ECU and steps under their blocks, then re-compares unchanged', async () => {
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    expect(jira.writes).toEqual([])
    const approval = { reviewId: review.reviewId, actions: decisionsFor(review) }
    const response = await request('/api/jira/apply', compareRequest('', approval))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'applied', errors: 0 })
    expect(jira.children).toHaveLength(10)
    const byIbKey = new Map(jira.children.map(child => [
      (child.properties?.[SYNC_PROPERTY] as { key: string }).key, child,
    ]))
    for (const action of review.actions) {
      const created = byIbKey.get(action.ibKey ?? '')!
      expect(created.fields.parent?.key).toBe(action.parentIbKey ? byIbKey.get(action.parentIbKey)?.key : ecu.key)
      expect(created.fields.issuetype?.name).toBe(action.parentIbKey ? 'Workaround' : 'Commissioning Step')
    }
    const writes = jira.writes.length
    expect((await request('/api/jira/apply', compareRequest('', approval))).status).toBe(409)
    expect(jira.writes).toHaveLength(writes)
    const fresh = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text())
    expect(fresh.files[0].actions.every(action => action.type === 'unchanged')).toBe(true)
  })

  it('creates only block tickets, with step details in their descriptions, in the default Block only mode', async () => {
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const input = { ...comparisonInput, options: { ...DEFAULT_JIRA_PLAN_OPTIONS, ecuIssueKey: 'PRDFSI-90' } }
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest('', input))).text()).files[0]
    expect(review.blockers).toEqual([])
    const response = await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions: decisionsFor(review) }))
    expect(response.status).toBe(200)
    expect(jira.children.length).toBe(review.actions.length)
    expect(jira.children.every(child => child.fields.issuetype?.name === 'Commissioning Step' && child.fields.parent?.key === ecu.key)).toBe(true)
    expect(String(jira.children.find(child => child.fields.summary === 'ECU Reset')?.fields.description)).toContain('Step 1: ECU Reset')
  })

  it('applies selected incoming and merged content while skipping a block and its steps', async () => {
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    const actions = decisionsFor(review)
    const skipped = review.actions.find(action => action.ibKey === 'ib1:0099:block-case')!
    expect(skipped).toBeDefined()
    for (const action of review.actions.filter(action => action.id === skipped.id || action.parentIbKey === skipped.ibKey)) {
      actions[action.id] = { choice: 'keep', checked: true }
    }
    const merged = review.actions.find(action => action.ibKey === 'ib1:0099:block-reset')!
    actions[merged.id] = { choice: 'merge', checked: true, summary: 'Reviewed reset', description: 'Reviewed reset instructions' }
    const response = await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'applied', errors: 0 })
    expect(jira.children).toHaveLength(Object.values(actions).filter(action => action.choice !== 'keep').length)
    expect(jira.children.find(child => child.fields.summary === 'Reviewed reset')?.fields.description).toBe('Reviewed reset instructions')
    expect(jira.children.some(child => (child.properties?.[SYNC_PROPERTY] as { key: string }).key === skipped.ibKey)).toBe(false)
  })

  it('merges a changed existing step and marks a reviewed removal without creating duplicates', async () => {
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const first = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    expect((await request('/api/jira/apply', compareRequest('', { reviewId: first.reviewId, actions: decisionsFor(first) }))).status).toBe(200)
    const changedXml = xml.replace('version="2.0"', 'version="2.1"')
      .replace('<DESC>Hard reset</DESC>', '<DESC>Hard reset, wait for DoIP</DESC>')
      .replace(/<SWITCH>[\s\S]*<\/SWITCH>/, '')
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest('', {
      ...comparisonInput, xml: changedXml,
    }))).text()).files[0]
    const changed = review.actions.find(action => action.ibKey === 'ib1:0099:step-reset')!
    expect(changed.type).toBe('update')
    expect(changed.current?.description).toContain('Hard reset')
    expect(changed.proposed?.description).toContain('wait for DoIP')
    const removed = review.actions.filter(action => action.type === 'remove')
    expect(removed).toHaveLength(2)
    const actions = decisionsFor(review)
    actions[changed.id] = { choice: 'merge', checked: true, summary: 'Team reviewed reset', description: 'Keep team checks; wait for DoIP' }
    actions[removed[0].id] = { choice: 'keep', checked: true }
    const response = await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'applied', errors: 0, held: 0 })
    expect(jira.children).toHaveLength(10)
    expect(jira.children.find(child => child.key === changed.issueKey)?.fields.description).toBe('Keep team checks; wait for DoIP')
    const kept = jira.children.find(child => child.key === removed[0].issueKey)!
    const marked = jira.children.find(child => child.key === removed[1].issueKey)!
    expect(kept.fields.labels).not.toContain('ib1-removed')
    expect(marked.fields.labels).toContain('ib1-removed')
    expect(marked.properties?.[SYNC_PROPERTY]).toMatchObject({ removedIn: '2.1' })
  })

  it.each([
    ['missing document name', { xml: xml.replace('<NAME>0099_Test_ECU</NAME>', '') }],
    ['missing version', { xml: xml.replace('version="2.0"', '') }],
    ['step-only tickets', { options: { ...comparisonOptions, granularity: 'step' } }],
    ['wrong step type', { options: { ...comparisonOptions, stepIssueType: 'Task' } }],
  ])('blocks applying %s', async (_name, update) => {
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest('', {
      ...comparisonInput, ...update,
    }))).text()).files[0]
    expect(review.blockers.length).toBeGreaterThan(0)
    expect((await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions: decisionsFor(review) }))).status).toBe(409)
    expect(jira.writes).toEqual([])
  })

  it.each(['description', 'labels', 'status', 'summary', 'parent'] as const)('rejects a stale review after Jira %s changes without making writes', async field => {
    const manual: JiraIssueRef = {
      key: 'PRDFSI-500',
      fields: { summary: 'Unrelated note', description: 'original', labels: [], status: { name: 'Open' }, parent: { key: ecu.key }, issuetype: { name: 'Task' } },
    }
    const jira = writableAtlassian([manual])
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    if (field === 'labels') manual.fields.labels = ['human-added']
    else if (field === 'status') manual.fields.status = { name: 'Done' }
    else if (field === 'parent') manual.fields.parent = { key: 'PRDFSI-999' }
    else manual.fields[field] = 'Changed by a person'
    const response = await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions: decisionsFor(review) }))
    expect(response.status).toBe(409)
    expect(await response.text()).toContain('changed since this review')
    expect(jira.writes).toEqual([])
  })

  it.each([
    ['unchecked action', (review: ReviewFile) => ({ ...decisionsFor(review), [review.actions[0].id]: { choice: 'accept', checked: false } })],
    ['invalid decision type', (review: ReviewFile) => ({ ...decisionsFor(review), [review.actions[0].id]: 'accept' })],
    ['invalid merge field', (review: ReviewFile) => ({ ...decisionsFor(review), [review.actions[0].id]: { choice: 'merge', checked: true, summary: 7, description: 'text' } })],
    ['unknown action', (review: ReviewFile) => ({ ...decisionsFor(review), unknown: { choice: 'accept', checked: true } })],
    ['long summary', (review: ReviewFile) => ({ ...decisionsFor(review), [review.actions[0].id]: { choice: 'merge', checked: true, summary: 'x'.repeat(256), description: 'text' } })],
  ])('rejects %s before writes', async (_name, choices) => {
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    expect((await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions: choices(review) }))).status).toBe(400)
    expect(jira.writes).toEqual([])
  })

  it('rejects skipping a new block while accepting its steps', async () => {
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    const actions = decisionsFor(review)
    actions[review.actions.find(action => action.ibKey === 'ib1:0099:block-reset')!.id] = { choice: 'keep', checked: true }
    expect((await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions }))).status).toBe(400)
    expect(jira.writes).toEqual([])
  })

  it('expires reviews after an hour', async () => {
    let time = Date.now()
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, () => time, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    time += 60 * 60 * 1000
    expect((await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions: decisionsFor(review) }))).status).toBe(409)
    expect(jira.writes).toEqual([])
  })

  it('links and merges an existing block without creating a duplicate or changing its status', async () => {
    const manual: JiraIssueRef = {
      key: 'PRDFSI-501', fields: {
        summary: 'SFD unlock', description: 'Existing team instructions', status: { name: 'Done' },
        parent: { key: ecu.key }, issuetype: { name: 'Commissioning Step' },
      },
    }
    const jira = writableAtlassian([manual])
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest('', {
      ...comparisonInput, adopt: true,
    }))).text()).files[0]
    expect(review.blockers).toEqual([])
    const adopted = review.actions.find(action => action.issueKey === manual.key)!
    expect(adopted.type).toBe('adopt')
    const actions: Record<string, ReviewedAction> = Object.fromEntries(review.actions.map(action => [action.id, { choice: 'keep', checked: true }]))
    actions[adopted.id] = {
      choice: 'merge', checked: true, summary: 'Reviewed SFD unlock', description: 'Merged team instructions',
    }
    const response = await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'applied', errors: 0 })
    expect(jira.children).toHaveLength(1)
    expect(manual.fields).toMatchObject({ summary: 'Reviewed SFD unlock', description: 'Merged team instructions', status: { name: 'Done' } })
    expect(manual.properties?.[SYNC_PROPERTY]).toMatchObject({ key: 'ib1:0099:block-std' })
  })

  it.each(['wrong type', 'wrong parent', 'duplicate names'])('does not link a %s match', async scenario => {
    const manual: JiraIssueRef = {
      key: 'PRDFSI-501', fields: {
        summary: 'SFD unlock', parent: { key: ecu.key }, issuetype: { name: 'Commissioning Step' },
      },
    }
    const children = [manual]
    if (scenario === 'wrong type') manual.fields.issuetype = { name: 'Workaround' }
    if (scenario === 'wrong parent') {
      const parent: JiraIssueRef = { key: 'PRDFSI-502', fields: { summary: 'Unrelated block', parent: { key: ecu.key }, issuetype: { name: 'Commissioning Step' } } }
      children.push(parent)
      manual.fields.parent = { key: parent.key }
    }
    if (scenario === 'duplicate names') children.push({ ...manual, key: 'PRDFSI-503' })
    const jira = writableAtlassian(children)
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest('', {
      ...comparisonInput, adopt: true,
    }))).text()).files[0]
    const action = review.actions.find(action => action.ibKey === 'ib1:0099:block-std')!
    expect(action).toMatchObject({ type: 'create', held: expect.stringContaining('missing or ambiguous') })
    const actions = decisionsFor(review)
    actions[action.id] = { choice: 'merge', checked: true, summary: 'Bypass hold', description: 'Not permitted' }
    expect([400, 409]).toContain((await request('/api/jira/apply', compareRequest('', { reviewId: review.reviewId, actions }))).status)
    expect(jira.writes).toEqual([])
  })

  it('reports partial failures, redacts credentials and never replays a consumed review', async () => {
    const jira = writableAtlassian()
    const original = jira.fetchImpl.getMockImplementation()!
    jira.fetchImpl.mockImplementation(async (input, init) => {
      if (init?.method === 'POST' && new URL(String(input)).pathname === '/rest/api/2/issue'
        && String(init.body).includes('"summary":"ECU Reset"')) {
        return Response.json({ errorMessages: ['private-test-token test@example.com'] }, { status: 400 })
      }
      return original(input, init)
    })
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    const approval = { reviewId: review.reviewId, actions: decisionsFor(review) }
    const response = await request('/api/jira/apply', compareRequest('', approval))
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ status: 'partial', errors: 3 })
    expect(text).not.toContain('private-test-token')
    expect(text).not.toContain('test@example.com')
    expect(jira.children).toHaveLength(7)
    expect((await request('/api/jira/apply', compareRequest('', approval))).status).toBe(409)
    expect(jira.children).toHaveLength(7)
  })

  it('serializes concurrent applies so the same review cannot create duplicate tickets', async () => {
    const jira = writableAtlassian()
    const original = jira.fetchImpl.getMockImplementation()!
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const review = parseReviewReport(await (await request('/api/jira/compare', compareRequest(''))).text()).files[0]
    let release: () => void = () => {}
    let started: () => void = () => {}
    const wait = new Promise<void>(resolve => { release = resolve })
    const reached = new Promise<void>(resolve => { started = resolve })
    jira.fetchImpl.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/myself')) {
        started()
        await wait
      }
      return original(input, init)
    })
    const approval = { reviewId: review.reviewId, actions: decisionsFor(review) }
    const first = request('/api/jira/apply', compareRequest('', approval))
    await reached
    try {
      expect((await request('/api/jira/apply', compareRequest('', approval))).status).toBe(409)
    } finally {
      release()
    }
    expect((await first).status).toBe(200)
    expect(jira.children).toHaveLength(10)
  })

  it('rejects a selected ECU whose explicit address disagrees with the document', async () => {
    const jira = writableAtlassian()
    const { request } = await setup(jira.fetchImpl, Date.now, true, true)
    const response = await request('/api/jira/compare', compareRequest('', {
      ...comparisonInput, xml: xml.replace('<ECU-ID>0099</ECU-ID>', '<ECU-ID>00A1</ECU-ID>'),
    }))
    expect(response.status).toBe(409)
    expect(await response.text()).toContain('does not match')
    expect(jira.writes).toEqual([])
  })
})

describe('live Jira comparison', () => {
  it('requires an authenticated same-origin JSON request and leaves write endpoints unavailable', async () => {
    const atlassian = comparisonAtlassian()
    const { request } = await setup(atlassian)
    expect((await request('/api/jira/compare', compareRequest(''))).status).toBe(401)
    const cookie = await connect(request)
    const init = compareRequest(cookie)
    expect((await request('/api/jira/compare', { ...init, headers: { Cookie: cookie } })).status).toBe(403)
    expect((await request('/api/jira/compare', { ...init, headers: { Cookie: cookie, Origin: LOCAL_ORIGIN } })).status).toBe(415)
    expect((await request('/api/jira/compare', { ...init, headers: { Cookie: cookie, Origin: 'https://other.example' } })).status).toBe(403)
    expect((await request('/api/jira/apply', init)).status).toBe(404)
    expect(atlassian.mock.calls).toHaveLength(2)
  })

  describe('personal local API token connection', () => {
    it('loads live ECUs and compares using only server-side Basic credentials without OAuth', async () => {
      const atlassian = comparisonAtlassian()
      const { request } = await setup(atlassian, Date.now, true)
      const session = await request('/api/jira/session')
      const text = await session.text()
      expect(JSON.parse(text)).toMatchObject({ connected: true, authMode: 'api-token' })
      expect(text).not.toContain('private-test-token')
      expect(text).not.toContain('test@example.com')
      expect((await request('/api/jira/hierarchy')).status).toBe(200)
      const response = await request('/api/jira/compare', compareRequest(''))
      expect(response.status).toBe(200)
      expect(parseReviewReport(await response.text()).files[0].ecuKey).toBe(ecu.key)
      expect(atlassian.mock.calls.length).toBeGreaterThan(0)
      for (const [input, init] of atlassian.mock.calls) {
        expect(String(input)).toMatch(/^https:\/\/scoutmotors\.atlassian\.net\/rest\/api\//)
        expect(init?.headers).toMatchObject({ Authorization: `Basic ${btoa('test@example.com:private-test-token')}` })
        expect(init?.method === 'GET' || String(input).endsWith('/search/jql')).toBe(true)
      }
    })

    it('rejects login/logout, cross-origin access and Jira writes without using the token', async () => {
      const atlassian = comparisonAtlassian()
      const { request } = await setup(atlassian, Date.now, true)
      expect((await request('/auth/login')).status).toBe(409)
      expect((await request('/auth/callback?code=x')).status).toBe(409)
      expect((await request('/api/jira/logout', compareRequest(''))).status).toBe(409)
      expect((await request('/api/jira/session', { headers: { Host: 'attacker.example' } })).status).toBe(403)
      expect((await request('/api/jira/hierarchy', { headers: { Origin: 'https://attacker.example' } })).status).toBe(403)
      expect((await request('/api/jira/hierarchy', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
      expect((await request('/api/jira/compare', { method: 'POST' })).status).toBe(403)
      expect((await request('/api/jira/apply', compareRequest(''))).status).toBe(404)
      expect(atlassian).not.toHaveBeenCalled()
    })

    it('surfaces invalid-token errors without exposing credentials or falling back to OAuth', async () => {
      const atlassian = vi.fn<typeof fetch>(async () => Response.json({ error: 'private-test-token' }, { status: 401 }))
      const { request } = await setup(atlassian, Date.now, true)
      const response = await request('/api/jira/hierarchy')
      expect(response.status).toBe(401)
      const text = await response.text()
      expect(text).toContain('.env API token')
      expect(text).not.toContain('private-test-token')
      expect(atlassian).toHaveBeenCalledTimes(1)
    })

    it('distinguishes a valid account with no Traveller access from invalid credentials', async () => {
      const atlassian = vi.fn<typeof fetch>(async input => String(input).endsWith('/myself')
        ? Response.json({ active: true }) : Response.json({}, { status: 404 }))
      const { request } = await setup(atlassian, Date.now, true)
      const response = await request('/api/jira/hierarchy')
      expect(response.status).toBe(404)
      expect(await response.text()).toContain('PRDFSI-35 was not found or your account cannot access it')
      expect(atlassian).toHaveBeenCalledTimes(2)
    })

    it('rejects other token destinations and empty credentials before starting', () => {
      for (const tokenConnection of [
        { baseUrl: 'https://other.example', email: 'test@example.com', apiToken: 'token' },
        { baseUrl: 'https://scoutmotors.atlassian.net', email: '', apiToken: 'token' },
        { baseUrl: 'https://scoutmotors.atlassian.net', email: 'test@example.com', apiToken: ' ' },
      ]) {
        expect(() => createLocalJiraServer({ tokenConnection, distPath: '/nonexistent' })).toThrow('Local token mode requires')
      }
    })
  })

  it('builds a fresh review with nested creation proposals and makes no Jira writes', async () => {
    const atlassian = comparisonAtlassian()
    const { request } = await setup(atlassian)
    const cookie = await connect(request)
    const response = await request('/api/jira/compare', compareRequest(cookie))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(text).not.toContain('private-test-token')
    const report = parseReviewReport(text)
    expect(report.files).toHaveLength(1)
    expect(report.files[0]).toMatchObject({ file: 'sample.xml', ecuKey: 'PRDFSI-90', ecuId: '0099', blockers: [] })
    expect(report.files[0].reviewId).toMatch(/^[a-f0-9]{64}$/)
    expect(report.files[0].actions).toHaveLength(10)
    expect(report.files[0].actions.every(action => action.type === 'create')).toBe(true)
    expect(report.files[0].actions.some(action => action.parentIbKey)).toBe(true)
    expect(atlassian.mock.calls.filter(([input, init]) =>
      String(input).includes('/ex/jira/') && init?.method !== 'GET' && !String(input).endsWith('/search/jql'))).toEqual([])
    expect(atlassian.mock.calls.some(([, init]) => String(init?.body).includes(SYNC_PROPERTY))).toBe(true)
  })

  it('keeps duplicate warnings, managed updates and removals in the existing planner', async () => {
    const property = (key: string) => ({
      [SYNC_PROPERTY]: { key, hash: 'old', ibName: '0099_Test_ECU', ibVersion: '1.0', ecuId: '0099', syncedAt: '' },
    })
    const children: JiraIssueRef[] = [
      { key: 'PRDFSI-91', fields: { summary: 'SFD unlock', parent: { key: ecu.key }, description: 'Old SFD details' }, properties: property('ib1:0099:block-std') },
      { key: 'PRDFSI-92', fields: { summary: 'ECU Reset', parent: { key: ecu.key }, description: 'Manual reset details' } },
      { key: 'PRDFSI-93', fields: { summary: 'Removed block', parent: { key: ecu.key } }, properties: property('ib1:0099:removed-block') },
    ]
    const { request } = await setup(comparisonAtlassian(children))
    const response = await request('/api/jira/compare', compareRequest(await connect(request)))
    expect(response.status).toBe(200)
    const report = parseReviewReport(await response.text())
    expect(report.files[0].actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'update', issueKey: 'PRDFSI-91', current: expect.objectContaining({ description: 'Old SFD details' }) }),
      expect.objectContaining({ type: 'create', held: expect.stringContaining('possible duplicate') }),
      expect.objectContaining({ type: 'remove', issueKey: 'PRDFSI-93', held: expect.stringContaining('removals need review') }),
    ]))
  })

  it('recognizes unchanged managed tickets including nested steps', async () => {
    const plan = buildJiraTicketPlan(new DOMParser().parseFromString(xml, 'application/xml'), 'sample.xml', comparisonOptions)
    const initial = planSync(plan, {
      ecuKey: ecu.key, ecuCandidates: [{ key: ecu.key, summary: ecu.fields.summary ?? '', description: '', property: null }],
      ecuError: '', children: [],
    }, { ...DEFAULT_SYNC_OPTIONS, parentKey: ecu.key })
    const keys = new Map(initial.actions.map((action, index) => [action.ticket?.ibKey, `PRDFSI-${100 + index}`]))
    const children: JiraIssueRef[] = initial.actions.map(action => ({
      key: keys.get(action.ticket?.ibKey)!,
      fields: {
        summary: action.summary,
        parent: { key: action.ticket?.parentIbKey ? keys.get(action.ticket.parentIbKey)! : ecu.key },
      },
      properties: {
        [SYNC_PROPERTY]: {
          key: action.ticket?.ibKey, hash: action.hash, ibName: plan.source.ibName,
          ibVersion: plan.source.version, ecuId: plan.ecu.ecuId, syncedAt: '',
        },
      },
    }))
    const { request } = await setup(comparisonAtlassian(children))
    const response = await request('/api/jira/compare', compareRequest(await connect(request)))
    expect(response.status).toBe(200)
    expect(parseReviewReport(await response.text()).files[0].actions.every(action => action.type === 'unchanged')).toBe(true)
  })

  it.each([
    ['malformed XML', { xml: '<IB-1><NAME>broken</IB-1>' }],
    ['wrong root', { xml: '<not-ib1 />' }],
    ['DTD', { xml: '<!DOCTYPE IB-1><IB-1 />' }],
    ['entity declaration', { xml: '<!ENTITY test "x"><IB-1 />' }],
    ['missing file name', { fileName: '' }],
    ['invalid project', { options: { ...comparisonOptions, projectKey: 'OTHER' } }],
    ['injected parent', { options: { ...comparisonOptions, ecuIssueKey: 'PRDFSI-90 OR project = OTHER' } }],
    ['invalid granularity', { options: { ...comparisonOptions, granularity: 'invalid' } }],
    ['invalid labels', { options: { ...comparisonOptions, extraLabels: [null] } }],
    ['unknown option', { options: { ...comparisonOptions, apply: true } }],
  ])('rejects %s before reading Jira', async (_name, update) => {
    const atlassian = comparisonAtlassian()
    const { request } = await setup(atlassian)
    const cookie = await connect(request)
    expect((await request('/api/jira/compare', compareRequest(cookie, { ...comparisonInput, ...update }))).status).toBe(400)
    expect(atlassian.mock.calls).toHaveLength(2)
  })

  it('rejects invalid JSON and oversized requests explicitly', async () => {
    const atlassian = comparisonAtlassian()
    const { request } = await setup(atlassian)
    const cookie = await connect(request)
    const init = compareRequest(cookie)
    expect((await request('/api/jira/compare', { ...init, body: '{invalid' })).status).toBe(400)
    const response = await request('/api/jira/compare', compareRequest(cookie, {
      ...comparisonInput, xml: 'x'.repeat(5 * 1024 * 1024),
    }))
    expect(response.status).toBe(413)
    expect(await response.text()).toContain('5 MiB')
    expect(atlassian.mock.calls).toHaveLength(2)
  })

  it.each(['PRDFSI-35', 'PRDFSI-999'])('rejects non-ECU or out-of-hierarchy destination %s', async key => {
    const { request } = await setup(comparisonAtlassian())
    const response = await request('/api/jira/compare', compareRequest(await connect(request), {
      ...comparisonInput, options: { ...comparisonOptions, ecuIssueKey: key },
    }))
    expect(response.status).toBe(403)
  })

  it('surfaces Jira permission failures rather than returning an empty comparison', async () => {
    const atlassian = comparisonAtlassian()
    const { request } = await setup(atlassian)
    const cookie = await connect(request)
    atlassian.mockResolvedValueOnce(Response.json({ error: 'private-test-token' }, { status: 403 }))
    const response = await request('/api/jira/compare', compareRequest(cookie))
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain('private-test-token')
  })

  it('refuses a hierarchy that changes between the hierarchy read and the ECU read', async () => {
    const atlassian = comparisonAtlassian()
    const stable = atlassian.getMockImplementation()!
    atlassian.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/search/jql') && String(init?.body).includes('parent = PRDFSI-90')) {
        return Response.json({ issues: [issue('PRDFSI-999', ecu.key)] })
      }
      return stable(input, init)
    })
    const { request } = await setup(atlassian)
    const response = await request('/api/jira/compare', compareRequest(await connect(request)))
    expect(response.status).toBe(409)
    expect(await response.text()).toContain('changed during comparison')
  })

  it('does not turn a failed ECU lookup into a successful comparison', async () => {
    const atlassian = comparisonAtlassian()
    const stable = atlassian.getMockImplementation()!
    atlassian.mockImplementation(async (input, init) => String(input).includes('/issue/PRDFSI-90?')
      ? Response.json({}, { status: 404 }) : stable(input, init))
    const { request } = await setup(atlassian)
    const response = await request('/api/jira/compare', compareRequest(await connect(request)))
    expect(response.status).toBe(502)
    expect(await response.text()).toContain('not found or is not visible')
  })

  it('rechecks the session on every comparison and rejects disconnected sessions', async () => {
    const atlassian = comparisonAtlassian()
    const { request } = await setup(atlassian)
    const cookie = await connect(request)
    await request('/api/jira/logout', { method: 'POST', headers: { Cookie: cookie, Origin: LOCAL_ORIGIN } })
    const response = await request('/api/jira/compare', compareRequest(cookie))
    expect(response.status).toBe(401)
    expect(atlassian.mock.calls).toHaveLength(2)
  })
})

describe('shared review report parser', () => {
  const report = {
    schemaVersion: 1, generatedAt: '2026-11-09T14:00:00Z',
    files: [{
      reviewId: 'snapshot', file: 'sample.xml', ibName: 'Test', version: '1', ecuId: '0099',
      ecuKey: ecu.key, blockers: [], notes: [],
      actions: [{ id: 'one', type: 'create', summary: 'Test', proposed: { summary: 'Test', description: 'Details' } }],
    }],
  }

  it('accepts the same report format for live results and uploaded CLI reports', () => {
    expect(parseReviewReport(JSON.stringify(report))).toEqual(report)
  })

  it.each([
    { ...report, schemaVersion: 2 },
    { ...report, files: [{ ...report.files[0], blockers: [null] }] },
    { ...report, files: [{ ...report.files[0], actions: [{ id: 'one', type: 'unknown', summary: 'Test' }] }] },
    { ...report, files: [{ ...report.files[0], actions: [{ id: 'one', type: 'update', summary: 'Test', current: { summary: [] } }] }] },
  ])('rejects invalid reports before rendering descriptions or actions', invalid => {
    expect(() => parseReviewReport(JSON.stringify(invalid))).toThrow('invalid review report')
  })
})

describe('local OAuth backend', () => {
  it('rejects invalid hosts, cross-origin requests, unauthenticated reads, and write endpoints', async () => {
    const { request } = await setup()
    expect((await request('/api/jira/session', { headers: { Host: 'attacker.example' } })).status).toBe(403)
    expect((await request('/api/jira/session', { headers: { Origin: 'https://attacker.example' } })).status).toBe(403)
    expect((await request('/auth/login', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
    expect((await request('/api/jira/hierarchy')).status).toBe(401)
    expect((await request('/api/jira/hierarchy', { method: 'POST' })).status).toBe(404)
    expect((await request('/api/jira/logout', { method: 'POST' })).status).toBe(403)
  })

  it('rejects missing, mismatched and expired OAuth state without exchanging tokens', async () => {
    let time = 0
    const atlassian = mockAtlassian()
    const { request } = await setup(atlassian, () => time)
    const { cookie, state } = await login(request)
    expect((await request(`/auth/callback?state=${state}&code=x`)).status).toBe(400)
    expect((await request('/auth/callback?state=bad&code=x', { headers: { Cookie: cookie } })).status).toBe(400)
    time = 10 * 60 * 1000 + 1
    expect((await request(`/auth/callback?state=${state}&code=x`, { headers: { Cookie: cookie } })).status).toBe(400)
    expect(atlassian).not.toHaveBeenCalled()
  })

  it('connects only the intended site, keeps tokens server-side, reads Jira, expires and disconnects', async () => {
    const atlassian = mockAtlassian()
    let time = 0
    const { request } = await setup(atlassian, () => time)
    const { cookie, state } = await login(request)
    const callback = await request(`/auth/callback?state=${state}&code=code`, { headers: { Cookie: cookie } })
    expect(callback.status).toBe(303)
    const connectedCookie = callback.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(connectedCookie).not.toBe(cookie)
    expect(connectedCookie).not.toContain('private-test-token')
    const status = await request('/api/jira/session', { headers: { Cookie: connectedCookie } })
    expect(await status.json()).toMatchObject({ connected: true })
    const hierarchy = await request('/api/jira/hierarchy', { headers: { Cookie: connectedCookie } })
    expect(hierarchy.status).toBe(200)
    expect(hierarchy.headers.get('cache-control')).toBe('no-store')
    expect(await hierarchy.json()).toMatchObject({ rootKey: 'PRDFSI-35', issues: [issue('PRDFSI-35')] })
    const jiraCall = atlassian.mock.calls.find(([input]) => String(input).includes('/issue/PRDFSI-35?'))
    expect(jiraCall?.[1]?.headers).toMatchObject({ Authorization: 'Bearer private-test-token' })
    expect((await request(`/auth/callback?state=${state}&code=code`, { headers: { Cookie: cookie } })).status).toBe(400)
    const logout = await request('/api/jira/logout', { method: 'POST', headers: { Origin: LOCAL_ORIGIN, Cookie: connectedCookie } })
    expect(logout.status).toBe(200)
    expect((await request('/api/jira/hierarchy', { headers: { Cookie: connectedCookie } })).status).toBe(401)
    const again = await login(request)
    const connected = await request(`/auth/callback?state=${again.state}&code=code`, { headers: { Cookie: again.cookie } })
    time = 3600 * 1000 + 1
    expect((await request('/api/jira/hierarchy', { headers: { Cookie: connected.headers.get('set-cookie')?.split(';')[0] ?? '' } })).status).toBe(401)
  })

  it('rejects a different Jira site instead of selecting the first OAuth resource', async () => {
    const atlassian = mockAtlassian()
    atlassian.mockImplementationOnce(async () => Response.json({ access_token: 'private-test-token', expires_in: 3600 }))
      .mockImplementationOnce(async () => Response.json([{ id: 'other', url: 'https://other.atlassian.net', scopes: ['read:jira-work'] }]))
    const { request } = await setup(atlassian)
    const { cookie, state } = await login(request)
    const response = await request(`/auth/callback?state=${state}&code=code`, { headers: { Cookie: cookie } })
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain('private-test-token')
  })

  it('surfaces denial and upstream errors without leaking token response bodies', async () => {
    const atlassian = vi.fn<typeof fetch>(async () => Response.json({ error: 'private-test-token' }, { status: 500 }))
    const { request } = await setup(atlassian)
    const first = await login(request)
    const denied = await request(`/auth/callback?state=${first.state}&error=access_denied`, { headers: { Cookie: first.cookie } })
    expect(denied.status).toBe(400)
    expect(atlassian).not.toHaveBeenCalled()
    const second = await login(request)
    const failed = await request(`/auth/callback?state=${second.state}&code=x`, { headers: { Cookie: second.cookie } })
    expect(failed.status).toBe(502)
    expect(await failed.text()).not.toContain('private-test-token')
  })
})

describe('Traveller hierarchy', () => {
  it('follows all descendants with parent relationships and deduplicates results', async () => {
    const searchIssues = vi.fn(async (jql: string) => {
      if (jql.includes('(PRDFSI-35)')) return [issue('PRDFSI-90', 'PRDFSI-35')]
      if (jql.includes('(PRDFSI-90)')) return [issue('PRDFSI-91', 'PRDFSI-90'), issue('PRDFSI-91', 'PRDFSI-90')]
      if (jql.includes('(PRDFSI-91)')) return [issue('PRDFSI-92', 'PRDFSI-91')]
      return []
    })
    const result = await readTravellerHierarchy({ getIssue: async () => issue('PRDFSI-35'), searchIssues })
    expect(result.issues.map(value => value.key)).toEqual(['PRDFSI-35', 'PRDFSI-90', 'PRDFSI-91', 'PRDFSI-92'])
    expect(searchIssues).toHaveBeenCalledTimes(4)
  })

  it('reports inaccessible roots and malformed hierarchy responses', async () => {
    await expect(readTravellerHierarchy({ getIssue: async () => null, searchIssues: vi.fn() })).rejects.toThrow('not found')
    await expect(readTravellerHierarchy({
      getIssue: async () => issue('PRDFSI-35'),
      searchIssues: async () => [issue('PRDFSI-90')],
    })).rejects.toThrow('expected hierarchy parent')
  })

  it('fails explicitly instead of returning an over-limit partial hierarchy', async () => {
    await expect(readTravellerHierarchy({
      getIssue: async () => issue('PRDFSI-35'),
      searchIssues: async () => Array.from({ length: 5000 }, (_, index) => issue(`PRDFSI-${1000 + index}`, 'PRDFSI-35')),
    })).rejects.toThrow('5,000-issue')
  })

  it('preserves Jira search pagination and uses bearer authorization', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ issues: [issue('PRDFSI-90', 'PRDFSI-35')], nextPageToken: 'next' }))
      .mockResolvedValueOnce(Response.json({ issues: [issue('PRDFSI-91', 'PRDFSI-35')] }))
    const client = createJiraRestClient({ baseUrl: 'https://api.atlassian.com/ex/jira/cloud', accessToken: 'token' }, fetchImpl)
    expect(await client.searchIssues('parent = PRDFSI-35')).toHaveLength(2)
    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer token' })
    const body = JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))
    expect(body.nextPageToken).toBe('next')
    expect(body.fields).toContain('parent')
  })
})
