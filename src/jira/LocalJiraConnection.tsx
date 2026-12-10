import { useEffect, useRef, useState } from 'react'
import type { JiraIssueRef } from './jiraClient.ts'
import type { SyncResult } from './jiraSync.ts'
import { DEFAULT_JIRA_PLAN_OPTIONS, ecuIdFromSummary, type JiraTicketPlan } from './ib1JiraPlan.ts'
import type { ReviewApprovalFile } from './review.ts'
import { parseReviewReport, type SyncReviewReport } from './review.ts'
import { ReviewPage } from './ReviewPage.tsx'

type Hierarchy = { rootKey: string; issues: JiraIssueRef[]; fetchedAt: string }

async function localRequest(path: string, method = 'GET', body?: unknown): Promise<Response> {
  const response = await fetch(path, {
    method, credentials: 'same-origin', cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!response.ok) {
    const result: unknown = await response.json()
    const message = typeof result === 'object' && result !== null && 'error' in result && typeof result.error === 'string'
      ? result.error : `Local Jira request failed (${response.status}).`
    throw new Error(message)
  }
  return response
}

function isHierarchy(value: unknown): value is Hierarchy {
  return typeof value === 'object' && value !== null && 'rootKey' in value && value.rootKey === 'PRDFSI-35'
    && 'fetchedAt' in value && typeof value.fetchedAt === 'string'
    && 'issues' in value && Array.isArray(value.issues) && value.issues.every((issue: unknown) =>
      typeof issue === 'object' && issue !== null && 'key' in issue && typeof issue.key === 'string'
      && 'fields' in issue && typeof issue.fields === 'object' && issue.fields !== null
      && (!('summary' in issue.fields) || typeof issue.fields.summary === 'string')
      && (!('issuetype' in issue.fields) || (typeof issue.fields.issuetype === 'object' && issue.fields.issuetype !== null
        && 'name' in issue.fields.issuetype && typeof issue.fields.issuetype.name === 'string')))
}

function isSyncResult(value: unknown): value is SyncResult {
  return typeof value === 'object' && value !== null
    && 'status' in value && ['applied', 'partial', 'blocked'].includes(String(value.status))
    && 'ecuKey' in value && (value.ecuKey === null || typeof value.ecuKey === 'string')
    && 'errors' in value && typeof value.errors === 'number'
    && 'held' in value && typeof value.held === 'number'
    && 'outcomes' in value && Array.isArray(value.outcomes) && value.outcomes.every((outcome: unknown) =>
      typeof outcome === 'object' && outcome !== null && 'type' in outcome
      && ['create-ecu', 'update-ecu', 'create', 'update', 'refresh', 'unchanged', 'adopt', 'remove'].includes(String(outcome.type))
      && 'summary' in outcome && typeof outcome.summary === 'string'
      && 'ok' in outcome && typeof outcome.ok === 'boolean'
      && (!('issueKey' in outcome) || typeof outcome.issueKey === 'string')
      && (!('detail' in outcome) || typeof outcome.detail === 'string')
      && (!('error' in outcome) || typeof outcome.error === 'string'))
}

async function readHierarchy(): Promise<Hierarchy> {
  const result: unknown = await (await localRequest('/api/jira/hierarchy')).json()
  if (!isHierarchy(result)) throw new Error('The local backend returned an invalid hierarchy.')
  return result
}

type LocalJiraConnectionProps = {
  plan: JiraTicketPlan | null
  xml: string
  onSelectEcu: (key: string) => void
  onApplying: (value: boolean) => void
}

export function LocalJiraConnection({ plan, xml, onSelectEcu, onApplying }: LocalJiraConnectionProps) {
  const local = window.location.origin === 'http://localhost:5184'
  const [hierarchy, setHierarchy] = useState<Hierarchy | null>(null)
  const [comparison, setComparison] = useState<{ plan: JiraTicketPlan; report: SyncReviewReport } | null>(null)
  const [busy, setBusy] = useState(local)
  const [busyLabel, setBusyLabel] = useState('Connecting to Jira…')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [authMode, setAuthMode] = useState<'api-token' | 'oauth' | null>(null)
  const [canApply, setCanApply] = useState(false)
  const [adopt, setAdopt] = useState(false)
  const operation = useRef(0)

  useEffect(() => {
    if (!local) return
    const id = ++operation.current
    async function initialize() {
      try {
        const status: unknown = await (await localRequest('/api/jira/session')).json()
        if (typeof status !== 'object' || status === null || !('connected' in status) || typeof status.connected !== 'boolean'
          || !('authMode' in status) || (status.authMode !== 'api-token' && status.authMode !== 'oauth')) {
          throw new Error('The local backend returned an invalid session status.')
        }
        if (operation.current === id) {
          setAuthMode(status.authMode)
          setCanApply('canApply' in status && status.canApply === true)
        }
        if (status.connected) {
          const result = await readHierarchy()
          if (operation.current === id) setHierarchy(result)
        } else if (operation.current === id) {
          setNotice('Connect your Atlassian account to load live ECUs.')
        }
      } catch (reason) {
        if (operation.current === id) setError(reason instanceof Error ? reason.message : 'Unable to check the Jira connection.')
      } finally {
        if (operation.current === id) setBusy(false)
      }
    }
    void initialize()
    return () => { operation.current += 1 }
  }, [local])

  if (!local) return null

  const ecus = hierarchy?.issues.filter(issue => issue.fields.issuetype?.name === DEFAULT_JIRA_PLAN_OPTIONS.ecuIssueType) ?? []
  const selectedKey = plan?.options.ecuIssueKey ?? ''
  const selectedEcu = ecus.find(issue => issue.key === selectedKey)
  const suggestedEcus = plan ? ecus.filter(issue =>
    ecuIdFromSummary(issue.fields.summary ?? '') === plan.ecu.ecuId.toUpperCase()) : []
  const currentReport = comparison?.plan === plan ? comparison?.report : null
  const documentAddress = plan?.ecu.ecuId.toUpperCase() ?? ''
  const selectedAddress = selectedEcu ? ecuIdFromSummary(selectedEcu.fields.summary ?? '') : ''
  // The backend rejects this mismatch too; disabling Compare explains it before a round trip.
  const addressMismatch = Boolean(plan && selectedAddress && selectedAddress !== documentAddress)
  const statusTone = error ? 'error' : busy ? 'pending' : hierarchy ? 'ok' : 'idle'
  const statusText = error ? 'Needs attention'
    : busy ? busyLabel
    : hierarchy ? `Connected · ${ecus.length} ECU${ecus.length === 1 ? '' : 's'}`
    : 'Not connected'

  async function load() {
    const id = ++operation.current
    setBusy(true)
    setBusyLabel('Loading ECUs…')
    setError('')
    setNotice('')
    setHierarchy(null)
    setComparison(null)
    try {
      const result = await readHierarchy()
      if (operation.current === id) setHierarchy(result)
    } catch (reason) {
      if (operation.current === id) setError(reason instanceof Error ? reason.message : 'Unable to load the Jira hierarchy.')
    } finally {
      if (operation.current === id) setBusy(false)
    }
  }

  async function compare() {
    if (!plan || !selectedEcu) return
    const id = ++operation.current
    setBusy(true)
    setBusyLabel('Comparing with live Jira…')
    setError('')
    setNotice('')
    setComparison(null)
    try {
      const response = await localRequest('/api/jira/compare', 'POST', {
        xml, fileName: plan.source.fileName, options: plan.options, adopt,
      })
      const report = parseReviewReport(await response.text())
      if (operation.current === id) setComparison({ plan, report })
    } catch (reason) {
      if (operation.current === id) setError(reason instanceof Error ? reason.message : 'Unable to compare with live Jira.')
    } finally {
      if (operation.current === id) setBusy(false)
    }
  }

  async function apply(approval: ReviewApprovalFile['files'][number]): Promise<SyncResult> {
    setBusy(true)
    setBusyLabel('Applying approved changes…')
    onApplying(true)
    try {
      const result: unknown = await (await localRequest('/api/jira/apply', 'POST', approval)).json()
      if (!isSyncResult(result)) {
        throw new Error('Invalid apply response. Jira may have changed; compare again before retrying.')
      }
      return result
    } finally {
      setBusy(false)
      onApplying(false)
    }
  }

  async function disconnect() {
    const id = ++operation.current
    setBusy(true)
    setBusyLabel('Disconnecting…')
    setError('')
    setComparison(null)
    setHierarchy(null)
    try {
      await localRequest('/api/jira/logout', 'POST')
      if (operation.current === id) setNotice('Disconnected. The local server discarded your session token.')
    } catch (reason) {
      if (operation.current === id) setError(reason instanceof Error ? reason.message : 'Unable to disconnect from Jira.')
    } finally {
      if (operation.current === id) setBusy(false)
    }
  }

  return (
    <section className="local-jira-connection" aria-label="Local Jira connection" aria-busy={busy}>
      <header className="live-jira__header">
        <div>
          <p className="eyebrow">Step 3 · Live Jira</p>
          <h2>{canApply ? 'Compare, review and apply' : 'Compare with live Jira (read only)'}</h2>
          <p>{authMode === 'oauth'
            ? 'Connect to Scout Jira, then select the ECU under Traveller PRDFSI-35 that matches your IB1 XML.'
            : 'Uses the Jira account in .env on this computer. Select the ECU under Traveller PRDFSI-35 that matches your IB1 XML.'}</p>
        </div>
        <span className={`live-jira__status live-jira__status--${statusTone}`} role="status">{statusText}</span>
      </header>

      {error && <p className="review-error" role="alert">{error}</p>}
      {notice && <p className="live-jira__notice" role="status">{notice}</p>}
      {!hierarchy && !busy && (
        <div className="live-jira__actions">
          {authMode === 'oauth' && <a className="export-button primary-button" href="/auth/login">Connect Jira</a>}
          {(authMode !== 'oauth' || error) && (
            <button type="button" className="export-button" onClick={() => void load()}>Retry loading ECUs</button>
          )}
        </div>
      )}

      {hierarchy && (
        <div className="live-jira__body">
          <div className="live-jira__grid">
            <div className="live-jira__field">
              <label className="live-jira-destination">
                <span>Live Jira ECU</span>
                <select value={selectedEcu ? selectedKey : ''} disabled={busy || !plan} aria-describedby="live-jira-ecu-hint" onChange={event => {
                  setComparison(null)
                  setError('')
                  onSelectEcu(event.target.value)
                }}>
                  <option value="">Select the ECU corresponding to this XML</option>
                  {ecus.map(ecu => <option key={ecu.key} value={ecu.key}>{ecu.key} — {ecu.fields.summary}</option>)}
                </select>
              </label>
              <small id="live-jira-ecu-hint">
                {ecus.length} accessible ECUs under {hierarchy.rootKey} · fetched {new Date(hierarchy.fetchedAt).toLocaleString()}.
                Issues hidden by your Jira permissions are not listed.
              </small>
            </div>
            <div className="live-jira__document">
              <span>IB1 document</span>
              {plan ? (
                <>
                  <strong>{plan.source.ibName} v{plan.source.version || '(missing version)'}</strong>
                  <small>ECU {plan.ecu.ecuId} · {plan.source.documentId || 'No document ID'}</small>
                </>
              ) : <small>Load an IB1 XML above to choose its Jira destination.</small>}
            </div>
          </div>

          {plan && selectedEcu && (addressMismatch ? (
            <p className="live-jira__match live-jira__match--error" role="alert">
              {selectedEcu.key} has diagnostic address {selectedAddress}, but this document is ECU {documentAddress}. Select the matching ECU.
            </p>
          ) : selectedAddress ? (
            <p className="live-jira__match live-jira__match--ok">
              <span aria-hidden="true">✓</span> {selectedEcu.key} matches the document’s diagnostic address {documentAddress}.
            </p>
          ) : (
            <p className="live-jira__match">
              {selectedEcu.key} has no diagnostic address in its summary. Confirm in Jira that it is the right ECU before comparing.
            </p>
          ))}
          {plan && !selectedEcu && (
            <div className="live-jira__match">
              <p>
                {plan.options.ecuIssueKey
                  ? `${plan.options.ecuIssueKey} is not an accessible ECU under ${hierarchy.rootKey}. `
                  : ''}
                {suggestedEcus.length
                  ? `Suggested by diagnostic address ${documentAddress}: ${suggestedEcus.map(ecu => `${ecu.key} — ${ecu.fields.summary}`).join('; ')}. Confirm before selecting.`
                  : `No ECU summary contains diagnostic address ${documentAddress}. Find the right ECU in Jira and select it from the list.`}
              </p>
              {suggestedEcus.length === 1 && (
                <button type="button" className="export-button" disabled={busy} onClick={() => {
                  setComparison(null)
                  setError('')
                  onSelectEcu(suggestedEcus[0].key)
                }}>Select matching ECU {suggestedEcus[0].key}</button>
              )}
            </div>
          )}

          <label className="live-jira__option">
            <input type="checkbox" checked={adopt} disabled={busy} onChange={event => {
              setAdopt(event.target.checked)
              setComparison(null)
            }} />
            <span>
              <strong>Offer to link existing tickets</strong>
              <small>Use when matching tickets were created by hand. Only unambiguous name, type and parent matches are offered, instead of creating duplicates.</small>
            </span>
          </label>

          <div className="live-jira__actions">
            <button type="button" className="export-button primary-button" disabled={busy || !plan || !selectedEcu || addressMismatch} onClick={() => void compare()}>
              Compare XML with live Jira
            </button>
            <button type="button" className="export-button" onClick={() => void load()} disabled={busy}>Refresh ECU list</button>
            {authMode === 'oauth' && <button type="button" className="export-button" onClick={() => void disconnect()} disabled={busy}>Disconnect</button>}
          </div>
        </div>
      )}

      <p className="live-jira__footnote">
        Your XML is sent only to the local server on this computer and parsed in memory.{' '}
        {canApply
          ? 'Only the decisions you check off and approve are written to Jira.'
          : 'Jira writes are disabled in this mode. To apply changes, stop the server and run npm run jira:local:write.'}
        {authMode === 'api-token' && ' This is a personal connection: press Ctrl+C in its terminal to disconnect, and never share it.'}
      </p>
      {currentReport && (
        <ReviewPage
          key={currentReport.files[0]?.reviewId}
          liveReport={currentReport}
          onApply={canApply ? apply : undefined}
          onCompareAgain={() => void compare()}
        />
      )}
    </section>
  )
}
