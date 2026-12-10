type TicketWorkflowProps = {
  stage: 'load' | 'preview' | 'review'
  onLoad?: () => void
  onPreview?: () => void
  onReview?: () => void
}

export function TicketWorkflow({ stage, onLoad, onPreview, onReview }: TicketWorkflowProps) {
  return (
    <nav className="ticket-workflow" aria-label="Ticket workflow">
      <ol>
        <li aria-current={stage === 'load' ? 'step' : undefined}>
          {onLoad ? (
            <button type="button" onClick={onLoad}><span>1</span>Load document</button>
          ) : (
            <a href="#/"><span>1</span>Load document</a>
          )}
        </li>
        <li aria-current={stage === 'preview' ? 'step' : undefined}>
          {onPreview ? (
            <button type="button" onClick={onPreview} disabled={stage === 'load'}><span>2</span>Preview tickets</button>
          ) : (
            <a href="#/"><span>2</span>Preview tickets</a>
          )}
        </li>
        <li aria-current={stage === 'review' ? 'step' : undefined}>
          {onReview ? (
            <button type="button" onClick={onReview} disabled={stage === 'load'}><span>3</span>Compare live Jira</button>
          ) : (
            <a href="#/review"><span>3</span>Review changes</a>
          )}
        </li>
      </ol>
      <p>Nothing changes in Jira until you review and explicitly approve it.</p>
      {window.location.origin !== 'http://localhost:5184' && <details className="jira-account-guide">
        <summary>Use Jira with your own account</summary>
        <p>
          This website previews documents in your browser and never asks for credentials.
          To compare with live Jira and apply reviewed changes, each teammate runs the local
          Jira app on their own computer with their own Jira API token. No OAuth setup is needed.
        </p>
        <ol>
          <li>Install Node.js 22.18 or newer, clone the repository, and run <code>npm ci</code>.</li>
          <li>
            Copy <code>.env.example</code> to <code>.env</code>. Keep <code>JIRA_BASE_URL</code> as provided and
            enter your own <code>JIRA_EMAIL</code> and <code>JIRA_API_TOKEN</code>. Never share or commit this file.
          </li>
          <li>Run <code>npm run jira:local:write</code> and open <a href="http://localhost:5184">localhost:5184</a>.</li>
          <li>Load XML, select its ECU, compare live Jira, check off each decision, then confirm Apply.</li>
        </ol>
        <p>
          <a href="https://github.com/josephbrooks-scout/IB1-JIRA-SYNC/blob/main/docs/user-guide.md" target="_blank" rel="noreferrer">
            Step-by-step user guide
          </a>
          {' · '}
          <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noreferrer">
            Create your own Jira API token
          </a>
        </p>
      </details>}
    </nav>
  )
}
