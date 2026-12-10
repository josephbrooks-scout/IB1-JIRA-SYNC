import { describe, expect, it } from 'vitest'
import { checkCredentials, readCredentials, withCredentials } from '../scripts/ib1-jira-setup.ts'

const template = '# comment\nJIRA_BASE_URL=https://scoutmotors.atlassian.net\nJIRA_EMAIL=your-own-jira-email@example.com\nJIRA_API_TOKEN=\nJIRA_CHILD_ISSUE_TYPE=Commissioning Step\n'

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status })

describe('first-time setup', () => {
  it('treats the template placeholders as missing and saves credentials without touching other settings', () => {
    expect(readCredentials(template)).toEqual({ email: '', token: '' })

    const saved = withCredentials(template, 'me@scout.com', 'tok=en')

    expect(saved).toBe('# comment\nJIRA_BASE_URL=https://scoutmotors.atlassian.net\nJIRA_EMAIL=me@scout.com\nJIRA_API_TOKEN=tok=en\nJIRA_CHILD_ISSUE_TYPE=Commissioning Step\n')
    expect(readCredentials(saved)).toEqual({ email: 'me@scout.com', token: 'tok=en' })
    expect(withCredentials('JIRA_PROJECT=PRDFSI\r\n', 'a@b.c', 't')).toBe('JIRA_PROJECT=PRDFSI\nJIRA_BASE_URL=https://scoutmotors.atlassian.net\nJIRA_EMAIL=a@b.c\nJIRA_API_TOKEN=t\n')
  })

  it('separates rejected credentials from network problems and warns about missing Jira access', async () => {
    expect(await checkCredentials('a', 'b', async () => json(401))).toMatchObject({ ok: false, reason: 'credentials' })
    expect(await checkCredentials('a', 'b', async () => { throw new TypeError('fetch failed') })).toMatchObject({ ok: false, reason: 'network' })

    const responses: Record<string, Response> = {
      myself: json(200, { displayName: 'Pat' }),
      issue: json(404),
      mypermissions: json(200, { permissions: { CREATE_ISSUES: { havePermission: true }, EDIT_ISSUES: { havePermission: true }, ASSIGN_ISSUES: { havePermission: false }, TRANSITION_ISSUES: { havePermission: true } } }),
    }
    const check = await checkCredentials('a', 'b', async (url) => responses[/\/api\/3\/(\w+)/.exec(String(url))![1]])

    expect(check).toEqual({ ok: true, name: 'Pat', warnings: [
      'This account cannot open PRDFSI-35. Ask your Jira administrator for PRDFSI access.',
      'Missing PRDFSI permission(s): ASSIGN_ISSUES. You can compare, but Apply may fail.',
    ] })
  })
})
