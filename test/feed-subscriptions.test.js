import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import WebSocket from 'ws'
import { createDashboardServer } from '../src/dashboard-server.js'
import { matchesSubscription, groupSlug } from '../src/feed-filter.js'

const groups = [{ id: 'ops@g.us', name: 'Production Team' }, { id: 'stage@g.us', name: 'Stage' }]
const messages = [
  { id: 'one', chatId: 'ops@g.us', text: '#FOH Ready' },
  { id: 'two', chatId: 'ops@g.us', text: '#foh2 Not for FOH' },
  { id: 'three', chatId: 'stage@g.us', text: '#foh Stage ready' },
  { id: 'four', chatId: 'ops@g.us', text: 'No tag' },
]

test('hashtag matching is exact, case-insensitive, and ambiguous group slugs fail closed', () => {
  assert.equal(groupSlug(groups[0]), 'production-team')
  const sub = { group: 'production-team', tag: 'foh' }
  assert.deepEqual(messages.filter(m => matchesSubscription(m, sub, groups)).map(m => m.id), ['one'])
  assert.equal(matchesSubscription(messages[0], sub, [...groups, { id: 'duplicate@g.us', name: 'Production Team' }]), false)
})

test('REST and WebSocket subscriptions filter history and live events without disclosing group directory or webhooks', async () => {
  let state = { connected: true, hasGroupPin: true, knownGroups: [{ id: 'secret', name: 'Private' }], watchedGroups: groups, messages, webhooks: [{ headers: { authorization: 'secret' } }], keywordMode: 'keywords', keywords: ['unrelated'] }
  const server = createDashboardServer({ host: '127.0.0.1', port: 0, getState: () => state, verifyGroupPin: pin => pin === '1234' })
  let ws
  try {
    await server.ready
    const query = 'group=production-team&tag=%23foh'
    const rest = await fetch(server.url + '/api/messages?' + query).then(r => r.json())
    assert.deepEqual(rest.messages.map(m => m.id), ['one'])
    const safe = await fetch(server.url + '/api/state').then(r => r.json())
    assert.equal('knownGroups' in safe, false)
    assert.equal('webhooks' in safe, false)
    const admin = await fetch(server.url + '/api/state', { headers: { 'x-group-pin': '1234' } }).then(r => r.json())
    assert.equal(admin.knownGroups[0].name, 'Private')
    const html = await fetch(server.url + '/web/production-team?tag=foh').then(r => r.text())
    assert.match(html, /feedQuery/)
    ws = new WebSocket(server.url.replace('http:', 'ws:') + '/ws?' + query)
    const [initial] = await once(ws, 'message')
    assert.deepEqual(JSON.parse(initial).payload.messages.map(m => m.id), ['one'])
    assert.equal('knownGroups' in JSON.parse(initial).payload, false)
    const received = []
    ws.on('message', data => received.push(JSON.parse(data)))
    for (const message of messages) server.broadcast({ type: 'new-message', payload: { message } })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(received.map(event => event.payload.message.id), ['one'])
    state = { ...state, messages: [] }
    const next = once(ws, 'message')
    server.broadcast({ type: 'state', payload: state })
    assert.deepEqual(JSON.parse((await next)[0]).payload.messages, [])
    const csrf = await fetch(server.url + '/api/groups/forgot-pin', { method: 'POST', headers: { origin: 'https://other.test' } })
    assert.equal(csrf.status, 403)
  } finally { ws?.terminate(); await server.close() }
})
