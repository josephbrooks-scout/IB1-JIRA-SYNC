import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { DOMParser } from '@xmldom/xmldom'
import { createJiraRestClient, JiraRequestError, type JiraApi, type JiraConnection, type JiraIssueRef } from '../src/jira/jiraClient.ts'
import { buildJiraTicketPlan, DEFAULT_JIRA_PLAN_OPTIONS, ecuIdFromSummary, type JiraTicketPlan } from '../src/jira/ib1JiraPlan.ts'
import { applySync, DEFAULT_SYNC_OPTIONS, planSync, readJiraState, type JiraState, type SyncOptions } from '../src/jira/jiraSync.ts'
import { buildReviewFile, validateReviewApproval, type ReviewFile, type SyncReviewReport } from '../src/jira/review.ts'
import { serveLocalBaseline } from './localBaseline.ts'

export const LOCAL_ORIGIN = 'http://localhost:5184'
export const CALLBACK_URL = `${LOCAL_ORIGIN}/auth/callback`
const SITE = 'https://scoutmotors.atlassian.net'
const SESSION_COOKIE = 'ib1_local_session'
const STATE_TTL = 10 * 60 * 1000
const SESSION_TTL = 60 * 60 * 1000
const MAX_ISSUES = 5000
const MAX_COMPARISON_BYTES = 5 * 1024 * 1024

type Session = {
  state?: string
  expiresAt: number
  accessToken?: string
  cloudId?: string
}

type ServerOptions = {
  distPath: string
  fetchImpl?: typeof fetch
  now?: () => number
  reportError?: (message: string) => void
  allowWrites?: boolean
} & ({
  clientId: string
  clientSecret: string
} | {
  tokenConnection: Extract<JiraConnection, { email: string }>
})

class LocalError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function readTravellerHierarchy(jira: Pick<JiraApi, 'getIssue' | 'searchIssues'>) {
  const root = await jira.getIssue('PRDFSI-35')
  if (!root) throw new LocalError(404, 'PRDFSI-35 was not found or your account cannot access it.')
  const issues: JiraIssueRef[] = [root]
  const seen = new Set([root.key])
  let parents = [root.key]
  while (parents.length) {
    const next: string[] = []
    for (let offset = 0; offset < parents.length; offset += 50) {
      const keys = parents.slice(offset, offset + 50)
      if (keys.some(key => !/^PRDFSI-\d+$/.test(key))) {
        throw new LocalError(502, 'Jira returned an unexpected issue key in the Traveller hierarchy.')
      }
      const children = await jira.searchIssues(`project = PRDFSI AND parent in (${keys.join(',')}) ORDER BY key`)
      for (const child of children) {
        if (seen.has(child.key)) continue
        if (!child.fields.parent || !keys.includes(child.fields.parent.key)) {
          throw new LocalError(502, 'Jira returned an issue without its expected hierarchy parent.')
        }
        seen.add(child.key)
        issues.push(child)
        next.push(child.key)
        if (issues.length > MAX_ISSUES) {
          throw new LocalError(422, 'The Traveller hierarchy exceeds the 5,000-issue limit. No partial result was returned.')
        }
      }
    }
    parents = next
  }
  return { rootKey: root.key, issues, fetchedAt: new Date().toISOString() }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function equalState(left: string, right: string) {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new LocalError(415, 'Live comparison requires application/json.')
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_COMPARISON_BYTES) {
      req.resume()
      throw new LocalError(413, 'The live comparison request exceeds the 5 MiB limit.')
    }
    chunks.push(buffer)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new LocalError(400, 'The live comparison request is not valid JSON.')
  }
  return value
}

async function readComparison(req: IncomingMessage) {
  const value = await readJson(req)
  if (!isRecord(value) || typeof value.xml !== 'string' || !value.xml.trim()
    || typeof value.fileName !== 'string' || !value.fileName.trim() || value.fileName.length > 255
    || !isRecord(value.options)) {
    throw new LocalError(400, 'Provide IB1 XML, a file name, and ticket planning options.')
  }
  if (value.adopt !== undefined && typeof value.adopt !== 'boolean') {
    throw new LocalError(400, 'Link matching existing tickets must be a boolean.')
  }
  const options = { ...DEFAULT_JIRA_PLAN_OPTIONS }
  for (const [key, option] of Object.entries(value.options)) {
    if (key === 'extraLabels') {
      if (!Array.isArray(option) || option.length > 100 || !option.every(label => typeof label === 'string' && label.length <= 255)) {
        throw new LocalError(400, 'Extra labels must be a list of at most 100 strings, each at most 255 characters.')
      }
      options.extraLabels = option
    } else if (key === 'granularity') {
      if (option !== 'nested' && option !== 'block' && option !== 'step') {
        throw new LocalError(400, 'Choose nested, block, or step ticket granularity.')
      }
      options.granularity = option
    } else if (key === 'projectKey' || key === 'ecuIssueType' || key === 'childIssueType'
      || key === 'stepIssueType' || key === 'ecuIssueKey') {
      if (typeof option !== 'string' || !option.trim() || option.length > 255) {
        throw new LocalError(400, `Invalid ticket option: ${key}.`)
      }
      options[key] = option
    } else {
      throw new LocalError(400, `Unsupported ticket option: ${key}.`)
    }
  }
  if (options.projectKey !== 'PRDFSI' || !/^PRDFSI-\d+$/.test(options.ecuIssueKey)) {
    throw new LocalError(400, 'Select an existing PRDFSI ECU under Traveller PRDFSI-35.')
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(value.xml)) {
    throw new LocalError(400, 'IB1 XML with DTD or entity declarations is not supported.')
  }
  let document
  try {
    document = new DOMParser({ onError: () => { throw new Error('Invalid XML') } })
      .parseFromString(value.xml, 'application/xml')
  } catch {
    throw new LocalError(400, 'The file could not be parsed as XML.')
  }
  if (document.documentElement?.nodeName !== 'IB-1') {
    throw new LocalError(400, 'Live comparison needs XML with an IB-1 root element.')
  }
  return { plan: buildJiraTicketPlan(document, value.fileName, options), adopt: value.adopt === true }
}

function snapshotId(plan: JiraTicketPlan, state: JiraState, options: SyncOptions) {
  return createHash('sha256').update(JSON.stringify({
    plan, options,
    state: {
      ...state,
      children: [...state.children].sort((a, b) => a.key.localeCompare(b.key)),
      ecuCandidates: [...state.ecuCandidates].sort((a, b) => a.key.localeCompare(b.key)),
    },
  })).digest('hex')
}

export function createLocalJiraServer(options: ServerOptions) {
  const tokenConnection = 'tokenConnection' in options ? options.tokenConnection : null
  if (tokenConnection && (tokenConnection.baseUrl !== SITE
    || !tokenConnection.email.trim() || !tokenConnection.apiToken.trim())) {
    throw new Error('Local token mode requires the Scout Jira site and nonempty Jira email and API token.')
  }
  const sessions = new Map<string, Session>()
  const allowWrites = Boolean(tokenConnection && options.allowWrites)
  if (options.allowWrites && !tokenConnection) throw new Error('Browser writes require personal local API token mode. OAuth remains read only.')
  const reviews = new Map<string, {
    plan: JiraTicketPlan; syncOptions: SyncOptions; snapshot: string; review: ReviewFile; expiresAt: number
  }>()
  let applying = false
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const reportError = options.reportError ?? console.error
  const distPath = resolve(options.distPath)

  function json(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  function cookie(res: ServerResponse, id: string, maxAge: number) {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`)
  }

  async function oauthJson(url: string, init?: RequestInit): Promise<unknown> {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(30000), redirect: 'error' })
    if (!response.ok) throw new LocalError(502, `Atlassian authorization request failed (${response.status}). Try connecting again.`)
    return response.json()
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
    if (req.headers.host !== new URL(LOCAL_ORIGIN).host) throw new LocalError(403, 'Invalid local host.')
    if (req.headers.origin && req.headers.origin !== LOCAL_ORIGIN) throw new LocalError(403, 'Cross-origin access is not allowed.')
    if (await serveLocalBaseline(req, res)) return
    const url = new URL(req.url ?? '/', LOCAL_ORIGIN)
    if (tokenConnection && req.headers['sec-fetch-site'] === 'cross-site'
      && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/'))) {
      throw new LocalError(403, 'Start local Jira requests from this app.')
    }
    for (const [id, session] of sessions) {
      if (session.expiresAt <= now()) sessions.delete(id)
    }
    const sessionId = req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1)
    const session = sessionId ? sessions.get(sessionId) : undefined

    if (url.pathname === '/auth/login' && req.method === 'GET') {
      if (!('clientId' in options)) throw new LocalError(409, 'This local app uses the configured API token; Atlassian sign-in is disabled.')
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new LocalError(403, 'Start sign-in from the local IB1 tool.')
      if (sessions.size >= 100) throw new LocalError(429, 'Too many local sign-in sessions. Restart the local app to clear them.')
      if (sessionId) sessions.delete(sessionId)
      const id = randomBytes(32).toString('hex')
      const state = randomBytes(32).toString('hex')
      sessions.set(id, { state, expiresAt: now() + STATE_TTL })
      cookie(res, id, STATE_TTL / 1000)
      const target = new URL('https://auth.atlassian.com/authorize')
      target.search = new URLSearchParams({
        audience: 'api.atlassian.com', client_id: options.clientId,
        scope: 'read:jira-work', redirect_uri: CALLBACK_URL,
        state, response_type: 'code', prompt: 'consent',
      }).toString()
      res.writeHead(302, { Location: target.href })
      res.end()
      return
    }

    if (url.pathname === '/auth/callback' && req.method === 'GET') {
      if (!('clientId' in options)) throw new LocalError(409, 'This local app uses the configured API token; Atlassian sign-in is disabled.')
      if (!sessionId || !session?.state || !equalState(url.searchParams.get('state') ?? '', session.state)) {
        throw new LocalError(400, 'Invalid or expired OAuth state. Start sign-in again from the local tool.')
      }
      sessions.delete(sessionId)
      cookie(res, '', 0)
      if (url.searchParams.has('error')) throw new LocalError(400, 'Jira sign-in was denied or cancelled. No connection was established.')
      const code = url.searchParams.get('code')
      if (!code) throw new LocalError(400, 'Atlassian did not return an authorization code.')
      const token = await oauthJson('https://auth.atlassian.com/oauth/token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code', client_id: options.clientId,
          client_secret: options.clientSecret, code, redirect_uri: CALLBACK_URL,
        }),
      })
      if (!isRecord(token) || typeof token.access_token !== 'string' || typeof token.expires_in !== 'number' || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
        throw new LocalError(502, 'Atlassian returned an invalid token response.')
      }
      const resources = await oauthJson('https://api.atlassian.com/oauth/token/accessible-resources', {
        headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/json' },
      })
      if (!Array.isArray(resources)) throw new LocalError(502, 'Atlassian returned an invalid site list.')
      const site = resources.find((resource: unknown) => isRecord(resource) && resource.url === SITE && Array.isArray(resource.scopes) && resource.scopes.includes('read:jira-work'))
      if (!isRecord(site) || typeof site.id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(site.id)) {
        throw new LocalError(403, 'Authorize access to scoutmotors.atlassian.net with read:jira-work to use the local app.')
      }
      const id = randomBytes(32).toString('hex')
      const ttl = Math.min(token.expires_in * 1000, SESSION_TTL)
      sessions.set(id, { accessToken: token.access_token, cloudId: site.id, expiresAt: now() + ttl })
      cookie(res, id, Math.floor(ttl / 1000))
      res.writeHead(303, { Location: '/' })
      res.end()
      return
    }

    if (url.pathname === '/api/jira/session' && req.method === 'GET') {
      json(res, 200, { connected: Boolean(tokenConnection || session?.accessToken), authMode: tokenConnection ? 'api-token' : 'oauth', canApply: allowWrites, site: SITE, rootKey: 'PRDFSI-35' })
      return
    }
    if (url.pathname === '/api/jira/logout' && req.method === 'POST') {
      if (req.headers.origin !== LOCAL_ORIGIN) throw new LocalError(403, 'Logout requires a same-origin request.')
      if (tokenConnection) throw new LocalError(409, 'Stop the local server to disconnect the configured API token. No browser session is used.')
      if (sessionId) sessions.delete(sessionId)
      cookie(res, '', 0)
      json(res, 200, { connected: false })
      return
    }
    const comparison = url.pathname === '/api/jira/compare' && req.method === 'POST'
    const apply = allowWrites && url.pathname === '/api/jira/apply' && req.method === 'POST'
    if ((url.pathname === '/api/jira/hierarchy' && req.method === 'GET') || comparison || apply) {
      const connection: JiraConnection | null = tokenConnection ?? (session?.accessToken && session.cloudId
        ? { baseUrl: `https://api.atlassian.com/ex/jira/${session.cloudId}`, accessToken: session.accessToken }
        : null)
      if (!connection) throw new LocalError(401, 'Connect your Jira account first. Sessions expire after at most one hour.')
      if ((comparison || apply) && req.headers.origin !== LOCAL_ORIGIN) {
        throw new LocalError(403, 'Live comparison requires a same-origin request.')
      }
      const input = comparison ? await readComparison(req) : null
      let approval: { reviewId: string; actions: Record<string, unknown> } | null = null
      if (apply) {
        const value = await readJson(req)
        if (!isRecord(value) || typeof value.reviewId !== 'string' || !isRecord(value.actions)) {
          throw new LocalError(400, 'Provide a review snapshot and checked decisions.')
        }
        approval = { reviewId: value.reviewId, actions: value.actions }
        if (applying) throw new LocalError(409, 'Another apply is in progress. Wait, then compare Jira again.')
      }
      const jira = createJiraRestClient(connection, fetchImpl)
      if (apply) applying = true
      try {
        if (tokenConnection) {
          // Jira can hide an authentication failure behind an issue-not-found response.
          const identity = await fetchImpl(`${tokenConnection.baseUrl}/rest/api/3/myself`, {
            method: 'GET',
            headers: { Authorization: `Basic ${btoa(`${tokenConnection.email}:${tokenConnection.apiToken}`)}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(30000), redirect: 'error',
          })
          await identity.body?.cancel()
          if (!identity.ok) throw new JiraRequestError(identity.status, 'Jira account verification failed.')
        }
        const cached = approval ? reviews.get(approval.reviewId) : null
        if (approval && (!cached || cached.expiresAt <= now())) {
          if (cached) reviews.delete(approval.reviewId)
          throw new LocalError(409, 'This review expired or was already applied. Compare Jira again.')
        }
        const plan = input?.plan ?? cached?.plan ?? null
        const hierarchy = await readTravellerHierarchy(jira)
        if (!plan) {
          json(res, 200, hierarchy)
          return
        }
        const ecu = hierarchy.issues.find(issue => issue.key === plan.options.ecuIssueKey
          && issue.key !== hierarchy.rootKey
          && issue.fields.issuetype?.name === DEFAULT_JIRA_PLAN_OPTIONS.ecuIssueType)
        if (!ecu) throw new LocalError(403, 'The selected issue is not an accessible Electronic Control Unit under PRDFSI-35.')
        const destinationId = ecuIdFromSummary(ecu.fields.summary ?? '')
        if (destinationId && destinationId !== plan.ecu.ecuId.toUpperCase()) {
          throw new LocalError(409, `Document ECU ${plan.ecu.ecuId} does not match ${ecu.key}'s diagnostic address ${destinationId}. Select the correct ECU.`)
        }
        const syncOptions = cached?.syncOptions ?? { ...DEFAULT_SYNC_OPTIONS, parentKey: ecu.key, adopt: input?.adopt ?? false }
        const state = await readJiraState(jira, plan, syncOptions)
        if (state.ecuError) throw new LocalError(502, state.ecuError)
        const parents = new Map(hierarchy.issues.map(issue => [issue.key, issue.fields.parent?.key]))
        if (state.children.some(child => parents.get(child.key) !== child.parentKey)) {
          throw new LocalError(409, 'The Jira hierarchy changed during comparison. Refresh and compare again.')
        }
        const syncPlan = planSync(plan, state, syncOptions)
        if (!plan.source.version.trim()) syncPlan.blockers.push('The document has no version. Use a versioned IB1 XML before applying changes.')
        if (allowWrites && (plan.options.granularity === 'step'
          || plan.options.ecuIssueType !== DEFAULT_JIRA_PLAN_OPTIONS.ecuIssueType
          || plan.options.childIssueType !== DEFAULT_JIRA_PLAN_OPTIONS.childIssueType
          || (plan.options.granularity === 'nested' && plan.options.stepIssueType !== DEFAULT_JIRA_PLAN_OPTIONS.stepIssueType))) {
          syncPlan.blockers.push('Browser Apply requires Block only (or Block + steps) with Electronic Control Unit -> Commissioning Step (-> Workaround) issue types. Restore the default planning settings.')
        }
        const snapshot = snapshotId(plan, state, syncOptions)
        const review = buildReviewFile(syncPlan, plan.source.fileName, '')
        review.reviewId = createHash('sha256').update(JSON.stringify({ review, snapshot })).digest('hex')
        if (approval && cached) {
          if (cached.snapshot !== snapshot || cached.review.reviewId !== review.reviewId) {
            reviews.delete(approval.reviewId)
            throw new LocalError(409, 'Jira changed since this review. No writes were made. Compare and review again.')
          }
          if (syncPlan.blockers.length) throw new LocalError(409, `Apply blocked: ${syncPlan.blockers.join(' ')}`)
          const checked = validateReviewApproval(review, {
            reviewId: approval.reviewId,
            actions: approval.actions,
          })
          if (!checked.decisions) throw new LocalError(400, checked.errors.join(' '))
          // Consume before the first write: partial failures must be re-read, never replayed.
          reviews.delete(approval.reviewId)
          const result = await applySync(jira, syncPlan, syncOptions, () => new Date(now()), checked.decisions)
          const privateValues = 'email' in connection
            ? [connection.apiToken, connection.email, btoa(`${connection.email}:${connection.apiToken}`)]
            : [connection.accessToken]
          for (const outcome of result.outcomes) {
            if (outcome.error) {
              for (const value of privateValues) outcome.error = outcome.error.replaceAll(value, '[redacted]')
            }
          }
          json(res, 200, result)
          return
        }
        if (allowWrites) {
          for (const [id, entry] of reviews) if (entry.expiresAt <= now()) reviews.delete(id)
          if (reviews.size >= 100) throw new LocalError(429, 'Too many pending reviews. Restart the local app or wait for reviews to expire.')
          reviews.set(review.reviewId, { plan, syncOptions, snapshot, review, expiresAt: now() + SESSION_TTL })
        }
        const report: SyncReviewReport = {
          schemaVersion: 1,
          generatedAt: new Date().toISOString(),
          files: [review],
        }
        json(res, 200, report)
      } catch (error) {
        if (error instanceof JiraRequestError) {
          if (error.status === 401 && sessionId) sessions.delete(sessionId)
          throw new LocalError(error.status === 401 || error.status === 403 ? error.status : 502,
            tokenConnection
              ? `Jira request failed (${error.status}). Check the server's .env API token, account permissions, and token scope. Restart after changing credentials.`
              : `Jira read failed (${error.status}). Check your session, Jira permissions, and OAuth scopes.`)
        }
        throw error
      } finally {
        if (apply) applying = false
      }
      return
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) {
      throw new LocalError(404, allowWrites
        ? 'Unknown endpoint or unsupported method.'
        : 'Unknown endpoint or unsupported method. Jira writes are disabled in this mode.')
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new LocalError(405, 'Method not allowed.')
    const path = resolve(distPath, `.${decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)}`)
    if (!path.startsWith(`${distPath}${sep}`)) throw new LocalError(403, 'Invalid file path.')
    let content: Buffer
    try {
      content = await readFile(path)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new LocalError(404, 'Built application not found. Run npm run build before starting the local server.')
      }
      throw error
    }
    const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' }
    res.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' })
    res.end(req.method === 'HEAD' ? undefined : content)
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      const status = error instanceof LocalError ? error.status : 500
      const message = error instanceof LocalError ? error.message : 'Local backend request failed. Check connectivity and restart sign-in if necessary.'
      reportError(`Local Jira backend: ${status} ${message}`)
      json(res, status, { error: message })
    })
  })
  server.on('close', () => sessions.clear())
  return server
}
