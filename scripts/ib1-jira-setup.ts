// Guided first-time setup: installs dependencies and saves the user's own Jira credentials to .env after checking them.
// With --if-needed (used by the Start files) it only asks when dependencies are stale or the saved token no longer works.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const JIRA_BASE_URL = 'https://scoutmotors.atlassian.net'
const TRAVELLER_KEY = 'PRDFSI-35'
const TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens'
const NEEDED_PERMISSIONS = ['CREATE_ISSUES', 'EDIT_ISSUES', 'ASSIGN_ISSUES', 'TRANSITION_ISSUES']

export type CredentialCheck =
  | { ok: true; name: string; warnings: string[] }
  | { ok: false; reason: 'credentials' | 'network'; message: string }

// Sets or adds JIRA_EMAIL/JIRA_API_TOKEN while keeping every other line (comments, issue types) as it was.
export function withCredentials(envText: string, email: string, token: string): string {
  const values: Record<string, string> = { JIRA_BASE_URL, JIRA_EMAIL: email, JIRA_API_TOKEN: token }
  const seen = new Set<string>()
  const lines = envText.split(/\r?\n/).map((line) => {
    const name = /^\s*([A-Z_]+)\s*=/.exec(line)?.[1]
    if (!name || !(name in values)) return line
    seen.add(name)
    return `${name}=${values[name]}`
  })

  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  for (const name of Object.keys(values)) if (!seen.has(name)) lines.push(`${name}=${values[name]}`)

  return `${lines.join('\n')}\n`
}

export function readCredentials(envText: string): { email: string; token: string } {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s*=(.*)$`, 'm').exec(envText)?.[1].trim().replace(/^(['"])(.*)\1$/, '$2') ?? ''
  const email = value('JIRA_EMAIL')
  const token = value('JIRA_API_TOKEN')

  return {
    email: /^(your-own-|replace-with-)|@example\.com$/i.test(email) ? '' : email,
    token: token.startsWith('replace-with-') ? '' : token,
  }
}

export async function checkCredentials(email: string, token: string, fetchImpl: typeof fetch = fetch): Promise<CredentialCheck> {
  const headers = { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`, Accept: 'application/json' }
  const get = (path: string) => fetchImpl(`${JIRA_BASE_URL}${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) })

  try {
    const me = await get('/rest/api/3/myself')
    if (me.status === 401 || me.status === 403) {
      return { ok: false, reason: 'credentials', message: 'Jira did not accept this email and API token.' }
    }
    if (!me.ok) return { ok: false, reason: 'network', message: `Jira answered HTTP ${me.status}.` }

    const { displayName } = await me.json() as { displayName?: string }
    const warnings: string[] = []
    const traveller = await get(`/rest/api/3/issue/${TRAVELLER_KEY}?fields=summary`)
    if (!traveller.ok) warnings.push(`This account cannot open ${TRAVELLER_KEY}. Ask your Jira administrator for PRDFSI access.`)

    const permissions = await get(`/rest/api/3/mypermissions?projectKey=PRDFSI&permissions=${NEEDED_PERMISSIONS.join(',')}`)
    if (permissions.ok) {
      const granted = (await permissions.json() as { permissions: Record<string, { havePermission: boolean }> }).permissions
      const missing = NEEDED_PERMISSIONS.filter((name) => !granted[name]?.havePermission)
      if (missing.length) warnings.push(`Missing PRDFSI permission(s): ${missing.join(', ')}. You can compare, but Apply may fail.`)
    }

    return { ok: true, name: displayName ?? email, warnings }
  } catch (error) {
    return { ok: false, reason: 'network', message: `Could not reach Jira (${error instanceof Error ? error.message : String(error)}). Check your network or VPN.` }
  }
}

function dependenciesStale(root: string) {
  const installed = `${root}node_modules/.package-lock.json`
  return !existsSync(installed) || statSync(`${root}package-lock.json`).mtimeMs > statSync(installed).mtimeMs
}

let pipedLines: AsyncIterator<string> | undefined

// One reader for piped input, so answers given ahead of time are not lost between questions.
async function readPipedLine(question: string): Promise<string> {
  process.stdout.write(question)
  pipedLines ??= createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]()
  const line = await pipedLines.next()
  process.stdout.write('\n')

  return line.done ? '' : line.value.trim()
}

async function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) return readPipedLine(question)

  process.stdout.write(question)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')

  return new Promise((resolve) => {
    let answer = ''
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\u0003') {
          process.stdout.write('\n')
          process.exit(130)
        } else if (char === '\r' || char === '\n') {
          process.stdin.off('data', onData)
          process.stdin.setRawMode(false)
          process.stdin.pause()
          process.stdout.write('\n')
          resolve(answer.trim())
          return
        } else if (char === '\u007f' || char === '\b') {
          if (answer) {
            answer = answer.slice(0, -1)
            process.stdout.write('\b \b')
          }
        } else if (char >= ' ') {
          answer += char
          process.stdout.write('*')
        }
      }
    }
    process.stdin.on('data', onData)
  })
}

async function ask(question: string, fallback = ''): Promise<string> {
  const prompt = fallback ? `${question} [${fallback}]: ` : `${question}: `
  if (!process.stdin.isTTY) return (await readPipedLine(prompt)) || fallback

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(prompt)).trim() || fallback
  } finally {
    rl.close()
  }
}

async function main() {
  const { values } = parseArgs({ options: { 'if-needed': { type: 'boolean', default: false } } })
  const root = fileURLToPath(new URL('../', import.meta.url))
  const envPath = `${root}.env`

  if (dependenciesStale(root)) {
    console.log('Installing the tool (npm ci). This takes a minute the first time...')
    const install = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
    if (install.status !== 0) {
      console.error('Installing failed. Check your network connection, then try again.')
      process.exit(1)
    }
  }

  const envText = existsSync(envPath) ? readFileSync(envPath, 'utf8') : readFileSync(`${root}.env.example`, 'utf8')
  let { email, token } = readCredentials(envText)

  if (values['if-needed'] && email && token) {
    const check = await checkCredentials(email, token)
    if (check.ok || check.reason === 'network') {
      if (!check.ok) console.warn(`Warning: ${check.message} Starting anyway.`)
      return
    }
    console.log('\nYour saved Jira API token no longer works (it may have expired). Create a new one to continue.')
  } else {
    console.log('\nIB1 Jira Tickets setup — connects the tool to Jira with your own account.')
  }

  console.log(`\n1. Open ${TOKEN_PAGE}`)
  console.log('2. Select "Create API token", name it "IB1 Jira Tickets", and copy the token.')
  console.log('Your token is saved only in the .env file on this computer. Never share it.\n')

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    email = await ask('Jira email', email)
    const newToken = await askHidden(token ? 'Jira API token (paste it, or press Enter to keep the saved one): ' : 'Jira API token (paste it; it is not shown): ')
    token = newToken || token

    if (!email || !token) {
      console.log('Both the email and the API token are needed.\n')
      continue
    }

    process.stdout.write('Checking with Jira... ')
    const check = await checkCredentials(email, token)
    if (check.ok) {
      writeFileSync(envPath, withCredentials(envText, email, token), { mode: 0o600 })
      chmodSync(envPath, 0o600)
      console.log(`connected as ${check.name}.`)
      check.warnings.forEach((warning) => console.warn(`Warning: ${warning}`))
      console.log(values['if-needed'] ? '' : '\nSetup complete. Start the tool by double-clicking "Start IB1 Jira Tickets", or run: npm run jira:local:write')
      return
    }

    console.log(check.message)
    if (check.reason === 'network') process.exit(1)
    token = ''
    console.log('Check the email you use to sign in to Jira and paste a fresh token.\n')
  }

  console.error('Setup stopped after 3 attempts. Nothing was saved.')
  process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
