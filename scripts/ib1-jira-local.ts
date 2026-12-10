import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { JiraConnection } from '../src/jira/jiraClient.ts'
import { CALLBACK_URL, createLocalJiraServer, LOCAL_ORIGIN } from './localJiraServer.ts'

const { values } = parseArgs({ options: {
  token: { type: 'boolean', default: false },
  write: { type: 'boolean', default: false },
  open: { type: 'boolean', default: false },
} })
if (values.write && !values.token) {
  console.error('--write requires --token. OAuth mode remains read only.')
  process.exit(1)
}
if (existsSync(values.token ? '.env' : '.env.oauth.local')) process.loadEnvFile(values.token ? '.env' : '.env.oauth.local')
const clientId = process.env.ATLASSIAN_CLIENT_ID
const clientSecret = process.env.ATLASSIAN_CLIENT_SECRET
let tokenConnection: Extract<JiraConnection, { email: string }> | undefined
if (values.token) {
  const missing = ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN'].filter(name =>
    !process.env[name]?.trim() || process.env[name]?.startsWith('replace-with-'))
  if (missing.length) {
    console.error(`Missing or placeholder ${missing.join(', ')}. Configure your own credentials in .env; never share or commit them.`)
    process.exit(1)
  }
  const baseUrl = process.env.JIRA_BASE_URL!.replace(/\/+$/, '')
  if (baseUrl !== 'https://scoutmotors.atlassian.net') {
    console.error('Local token mode is restricted to https://scoutmotors.atlassian.net. Check JIRA_BASE_URL in .env.')
    process.exit(1)
  }
  tokenConnection = { baseUrl, email: process.env.JIRA_EMAIL!, apiToken: process.env.JIRA_API_TOKEN! }
} else if (!clientId?.trim() || !clientSecret?.trim() || clientId.startsWith('replace-with-') || clientSecret.startsWith('replace-with-')) {
  console.error('Missing or placeholder ATLASSIAN_CLIENT_ID or ATLASSIAN_CLIENT_SECRET. Replace both values in .env.oauth.local with the OAuth credentials from Atlassian Settings; never commit or share the secret.')
  process.exit(1)
}
const distPath = fileURLToPath(new URL('../dist/', import.meta.url))
if (!existsSync(`${distPath}/index.html`)) {
  console.error('Missing built application. Run npm run build first.')
  process.exit(1)
}
const server = createLocalJiraServer(tokenConnection
  ? { tokenConnection, distPath, allowWrites: values.write }
  : { clientId: clientId!, clientSecret: clientSecret!, distPath })
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port 5184 is already in use. The IB1 app may already be running in another terminal: open ${LOCAL_ORIGIN}, or stop that copy with Ctrl+C and run this command again.`
    : `Local Jira server failed: ${error.message}`)
  process.exitCode = 1
})
server.listen(5184, '127.0.0.1', () => {
  console.log(`\nIB1 Jira Tickets v${version} — local Jira app (${values.write ? 'compare, review and apply' : 'read-only comparison'})`)
  console.log(`Open ${LOCAL_ORIGIN} in your browser. Keep this terminal open while you work; press Ctrl+C to stop.`)
  if (tokenConnection) {
    console.log(`Uses the Jira account in .env for ${tokenConnection.baseUrl}. No browser login is needed.`)
    console.log('Personal use only: this server is reachable only from this computer. Never share it or its credentials.')
  } else {
    console.log(`Register this exact OAuth callback: ${CALLBACK_URL}`)
    console.log('OAuth tokens stay in memory and disappear on restart.')
  }
  console.log(values.write
    ? 'Jira changes are written only after every change is checked off and Apply is confirmed.'
    : 'No Jira writes are available in this mode.')
  if (values.open) openBrowser(LOCAL_ORIGIN)
})

function openBrowser(url: string) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
      : ['xdg-open', [url]]
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: process.platform === 'win32' })
  child.on('error', () => console.log(`Could not open a browser automatically; open ${url} yourself.`))
  child.unref()
}
