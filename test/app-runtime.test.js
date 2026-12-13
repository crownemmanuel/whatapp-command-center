import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { startCommandCenter } from "../src/app-runtime.js"

test("desktop runtime starts loopback dashboard without terminal setup", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wacc-runtime-"))
  const events = []
  const app = await startCommandCenter({
    args: [],
    dataDir: tempDir,
    desktop: true,
    host: "127.0.0.1",
    port: 0,
    openDashboard: false,
    onEvent: (event) => events.push(event),
    services: {
      runFirstSetup: async () => {
        throw new Error("terminal setup should not run in desktop mode")
      },
      resetWhatsAppSession: async () => {},
      setupWhatsAppSession: async ({ onQr }) => {
        await onQr("qr-code")
      },
      listWhatsAppGroups: async () => [{ id: "ops@g.us", name: "Ops" }],
      WhatsAppBridge: class FakeBridge {
        async start() {}
        async waitUntilReady() {}
        async stop() {}
      },
    },
  })

  try {
    assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(events.some((event) => event.type === "ready" && event.url === app.url), true)

    const status = await fetch(`${app.url}/api/desktop/status`).then((res) => res.json())
    assert.equal(status.onboardingRequired, true)
    assert.equal(status.state.connected, false)
  } finally {
    await app.shutdown()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
})

test("desktop rescan route returns while QR setup is still pending", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wacc-runtime-rescan-"))
  const app = await startCommandCenter({
    args: [],
    dataDir: tempDir,
    desktop: true,
    host: "127.0.0.1",
    port: 0,
    openDashboard: false,
    services: {
      runFirstSetup: async () => {
        throw new Error("terminal setup should not run in desktop mode")
      },
      resetWhatsAppSession: async () => {},
      setupWhatsAppSession: async ({ onQr }) => {
        await onQr("qr-code")
        return new Promise(() => {})
      },
      listWhatsAppGroups: async () => [{ id: "ops@g.us", name: "Ops" }],
      WhatsAppBridge: class FakeBridge {
        async start() {}
        async waitUntilReady() {}
        async stop() {}
      },
    },
  })

  try {
    const res = await fetch(`${app.url}/api/desktop/rescan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(500),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.onboardingRequired, true)
  } finally {
    await app.shutdown()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
})

test("desktop status requires onboarding while WhatsApp is disconnected", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wacc-runtime-disconnected-"))
  await fs.mkdir(tempDir, { recursive: true })
  await fs.writeFile(path.join(tempDir, "config.json"), JSON.stringify({
    dashboardPort: 3399,
    watchedGroups: [{ id: "ops@g.us", name: "Ops" }],
    knownGroups: [{ id: "ops@g.us", name: "Ops" }],
  }))

  const app = await startCommandCenter({
    args: [],
    dataDir: tempDir,
    desktop: true,
    host: "127.0.0.1",
    port: 0,
    openDashboard: false,
    services: {
      runFirstSetup: async () => {
        throw new Error("terminal setup should not run in desktop mode")
      },
      resetWhatsAppSession: async () => {},
      setupWhatsAppSession: async () => new Promise(() => {}),
      listWhatsAppGroups: async () => [{ id: "ops@g.us", name: "Ops" }],
      WhatsAppBridge: class FakeBridge {
        async start() {}
        async waitUntilReady() {}
        async stop() {}
      },
    },
  })

  try {
    const status = await fetch(`${app.url}/api/desktop/status`).then((res) => res.json())
    assert.equal(status.state.connected, false)
    assert.equal(status.onboardingRequired, true)
  } finally {
    await app.shutdown()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
})

test("forgot PIN route logs out WhatsApp and clears the group PIN", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wacc-runtime-forgot-pin-"))
  await fs.mkdir(tempDir, { recursive: true })
  await fs.writeFile(path.join(tempDir, "config.json"), JSON.stringify({
    dashboardPort: 3399,
    watchedGroups: [{ id: "ops@g.us", name: "Ops" }],
    knownGroups: [{ id: "ops@g.us", name: "Ops" }],
    groupPinHash: "set",
  }))

  const calls = []
  const app = await startCommandCenter({
    args: [],
    dataDir: tempDir,
    desktop: true,
    host: "127.0.0.1",
    port: 0,
    openDashboard: false,
    services: {
      runFirstSetup: async () => {
        throw new Error("terminal setup should not run in desktop mode")
      },
      resetWhatsAppSession: async () => {
        calls.push(["reset"])
      },
      setupWhatsAppSession: async () => new Promise(() => {}),
      listWhatsAppGroups: async () => [{ id: "ops@g.us", name: "Ops" }],
      WhatsAppBridge: class FakeBridge {
        async start() {}
        async waitUntilReady() {}
        async stop() {
          calls.push(["stop"])
        }
      },
    },
  })

  try {
    const res = await fetch(`${app.url}/api/groups/forgot-pin`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.onboardingRequired, true)
    assert.equal(app.state.hasGroupPin, false)
    assert.equal(app.state.watchedGroups.length, 0)
    assert.equal(app.state.knownGroups.length, 0)
    assert.deepEqual(app.state.messages, [])
    assert.deepEqual(app.state.webhooks, [])
    assert.deepEqual(calls, [["stop"], ["reset"]])
  } finally {
    await app.shutdown()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
})

test("webhooks fire for matching messages with templates and regex captures", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "wacc-runtime-webhooks-"))
  await fs.mkdir(tempDir, { recursive: true })
  await fs.writeFile(path.join(tempDir, "config.json"), JSON.stringify({
    dashboardPort: 3399,
    watchedGroups: [{ id: "ops@g.us", name: "Ops" }],
    knownGroups: [{ id: "ops@g.us", name: "Ops" }],
    webhooks: [
      {
        id: "all",
        enabled: true,
        triggerType: "all",
        method: "POST",
        url: "https://example.test/all",
        sendEntireMessage: true,
      },
      {
        id: "sender",
        enabled: true,
        triggerType: "sender",
        sender: "Ari",
        method: "PUT",
        url: "https://example.test/orders/{{orderId}}",
        headers: { "x-group": "{{groupName}}" },
        bodyTemplate: "{\"order\":\"{{orderId}}\",\"from\":\"{{sender}}\"}",
        regex: "order\\s+(?<orderId>\\d+)",
      },
      {
        id: "keyword",
        enabled: true,
        triggerType: "keyword",
        keyword: "urgent",
        method: "GET",
        url: "https://example.test/search?q={{match1}}",
        regex: "urgent\\s+(\\w+)",
      },
      {
        id: "miss",
        enabled: true,
        triggerType: "sender",
        sender: "Bea",
        method: "POST",
        url: "https://example.test/miss",
      },
    ],
  }))

  let bridgeOptions
  const requests = []
  const app = await startCommandCenter({
    args: [],
    dataDir: tempDir,
    desktop: true,
    host: "127.0.0.1",
    port: 0,
    openDashboard: false,
    services: {
      runFirstSetup: async () => {
        throw new Error("terminal setup should not run in desktop mode")
      },
      resetWhatsAppSession: async () => {},
      setupWhatsAppSession: async () => new Promise(() => {}),
      listWhatsAppGroups: async () => [{ id: "ops@g.us", name: "Ops" }],
      fetch: async (url, options) => {
        requests.push({ url, options })
        return { ok: true, status: 204, text: async () => "" }
      },
      WhatsAppBridge: class FakeBridge {
        constructor(options) {
          bridgeOptions = options
        }
        async start() {}
        async waitUntilReady() {}
        async stop() {}
      },
    },
  })

  try {
    bridgeOptions.onMessage({
      id: "m1",
      chatId: "ops@g.us",
      sender: "Ari",
      text: "urgent order 4721",
      ts: 123000,
    })

    await waitFor(() => requests.length === 3)

    assert.deepEqual(requests.map((request) => [request.options.method, request.url]), [
      ["POST", "https://example.test/all"],
      ["PUT", "https://example.test/orders/4721"],
      ["GET", "https://example.test/search?q=order"],
    ])
    assert.equal(requests[0].options.headers["content-type"], "application/json")
    assert.equal(JSON.parse(requests[0].options.body).text, "urgent order 4721")
    assert.equal(requests[1].options.headers["x-group"], "Ops")
    assert.equal(requests[1].options.body, "{\"order\":\"4721\",\"from\":\"Ari\"}")
    assert.equal("body" in requests[2].options, false)
  } finally {
    await app.shutdown()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
})

async function waitFor(predicate) {
  const started = Date.now()
  while (Date.now() - started < 1000) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(predicate(), true)
}

test('onboarding requires a PIN and protects group changes and settings at the API boundary', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wacc-pin-flow-'))
  const app = await startCommandCenter({ dataDir: tempDir, desktop: true, host: '127.0.0.1', port: 0, openDashboard: false,
    services: {
      setupWhatsAppSession: async () => {},
      listWhatsAppGroups: async () => [{ id: 'ops@g.us', name: 'Ops' }],
      WhatsAppBridge: class { async start() {} async waitUntilReady() {} async stop() {} },
    },
  })
  const post = (route, body) => fetch(app.url + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try {
    const status = await fetch(app.url + '/api/desktop/status').then(r => r.json())
    assert.equal('knownGroups' in status.state, false)
    assert.equal((await post('/api/groups/unlock', { pin: '' })).status, 403)
    assert.equal((await post('/api/onboarding/groups', { watchedGroups: [] })).status, 400)
    assert.equal((await post('/api/settings', { groupPinNew: '12' })).status, 400)
    assert.equal((await post('/api/settings', { groupPinNew: '598321' })).status, 200)
    assert.equal((await post('/api/groups/unlock', { pin: 'wrong' })).status, 403)
    assert.equal((await post('/api/groups/unlock', { pin: '598321' })).status, 200)
    assert.equal((await post('/api/settings', { messageFontSize: 80 })).status, 403)
    assert.equal((await post('/api/settings', { groupPinAuth: '598321', messageFontSize: 80 })).status, 200)
    assert.equal(app.state.messageFontSize, 80)
    const config = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
    assert.notEqual(config.groupPinHash, '598321')
    assert.match(config.groupPinHash, /^[a-f0-9]+:[a-f0-9]+$/)
  } finally { await app.shutdown(); await fs.rm(tempDir, { recursive: true, force: true }) }
})

test('desktop shell settings, second screen requests and shell messages flow through the runtime', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wacc-desktop-shell-'))
  const events = []
  const app = await startCommandCenter({ dataDir: tempDir, desktop: true, host: '127.0.0.1', port: 0, openDashboard: false,
    onEvent: (event) => events.push(event),
    services: {
      setupWhatsAppSession: async () => new Promise(() => {}),
      listWhatsAppGroups: async () => [],
      WhatsAppBridge: class { async start() {} async waitUntilReady() {} async stop() {} },
    },
  })
  const post = (route, body) => fetch(app.url + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try {
    const readyIndex = events.findIndex((event) => event.type === 'ready')
    assert.deepEqual(events[readyIndex + 1], { type: 'desktop-settings', minimizeToTray: false, secondScreenEnabled: false, secondScreenMonitor: '' })
    assert.equal(app.state.desktopApp, true)
    assert.deepEqual(app.state.screens, [])
    assert.equal(app.state.secondScreenOpen, false)

    assert.equal((await post('/api/settings', { groupPinNew: '598321', minimizeToTray: true, secondScreenEnabled: true, secondScreenMonitor: ' DELL U2720Q ' })).status, 200)
    assert.deepEqual(events.at(-1), { type: 'desktop-settings', minimizeToTray: true, secondScreenEnabled: true, secondScreenMonitor: 'DELL U2720Q' })
    assert.equal(app.state.minimizeToTray, true)
    assert.equal(app.state.secondScreenMonitor, 'DELL U2720Q')
    const config = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
    assert.equal(config.secondScreenEnabled, true)

    assert.equal((await post('/api/desktop/second-screen', { open: true })).status, 200)
    assert.deepEqual(events.at(-1), { type: 'second-screen', open: true, monitor: 'DELL U2720Q' })
    assert.equal((await post('/api/desktop/second-screen', { open: false, monitor: 'Built-in' })).status, 200)
    assert.deepEqual(events.at(-1), { type: 'second-screen', open: false, monitor: 'Built-in' })

    app.handleDesktopMessage({ type: 'screens', screens: [{ name: 'Built-in', width: 3024, height: 1964, primary: true }, 'junk'] })
    app.handleDesktopMessage({ type: 'second-screen-state', open: true })
    app.handleDesktopMessage({ type: 'unknown' })
    app.handleDesktopMessage(null)
    assert.deepEqual(app.state.screens, [{ name: 'Built-in', width: 3024, height: 1964, primary: true }])
    assert.equal(app.state.secondScreenOpen, true)
  } finally { await app.shutdown(); await fs.rm(tempDir, { recursive: true, force: true }) }
})

test('desktop port changes restart the backend, hide reaches the shell, and shutdown needs the token', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wacc-desktop-port-'))
  const events = []
  const app = await startCommandCenter({ dataDir: tempDir, desktop: true, host: '127.0.0.1', port: 0, openDashboard: false,
    shutdownToken: 'secret-token',
    onEvent: (event) => events.push(event),
    services: {
      setupWhatsAppSession: async () => {},
      listWhatsAppGroups: async () => [],
      WhatsAppBridge: class { async start() {} async waitUntilReady() {} async stop() {} },
    },
  })
  const post = (route, body, headers = {}) => fetch(app.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  try {
    assert.equal((await post('/api/settings', { groupPinNew: '598321' })).status, 200)
    assert.equal((await post('/api/settings', { groupPinAuth: '598321', dashboardPort: 80 })).status, 400)
    const res = await post('/api/settings', { groupPinAuth: '598321', dashboardPort: 4321 })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.restarting, true)
    assert.equal(body.dashboardPort, 4321)
    const config = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
    assert.equal(config.dashboardPort, 4321)
    await waitFor(() => events.some((event) => event.type === 'restart-backend' && event.port === 4321))

    assert.equal((await post('/api/desktop/hide', {})).status, 200)
    assert.equal(events.some((event) => event.type === 'hide-main'), true)

    assert.equal((await post('/api/desktop/shutdown', {})).status, 403)
    assert.equal((await post('/api/desktop/shutdown', {}, { 'x-wacc-shutdown-token': 'wrong-token!' })).status, 403)
  } finally { await app.shutdown(); await fs.rm(tempDir, { recursive: true, force: true }) }
})
