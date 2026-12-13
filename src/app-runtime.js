import fs from "node:fs/promises"
import { exec } from "node:child_process"
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import pino from "pino"
import { getMediaDir, getQrPath, getSessionDir, loadConfig, normalizeConfig, saveConfig } from "./config-store.js"
import { createDashboardServer } from "./dashboard-server.js"
import { runFirstSetup as runTerminalSetup } from "./setup.js"
import {
  WhatsAppBridge,
  listWhatsAppGroups,
  resetWhatsAppSession,
  setupWhatsAppSession,
} from "./whatsapp.js"

const LOG = pino({ name: "whatsapp-command-center", level: process.env.LOG_LEVEL || "info" })

export async function startCommandCenter(options = {}) {
  const args = options.args || []
  const previousDataDir = process.env.WACC_DATA_DIR
  if (options.dataDir) process.env.WACC_DATA_DIR = options.dataDir

  const desktop = options.desktop ?? process.env.WACC_DESKTOP === "1"
  const host = options.host || process.env.WACC_HOST || (desktop ? "127.0.0.1" : "0.0.0.0")
  const services = {
    WhatsAppBridge,
    listWhatsAppGroups,
    resetWhatsAppSession,
    runFirstSetup: runTerminalSetup,
    setupWhatsAppSession,
    fetch: globalThis.fetch,
    ...(options.services || {}),
  }

  let dashboard = null
  let bridge = null
  let config = await loadConfig()
  const sessionDir = getSessionDir()
  const mediaDir = getMediaDir()
  const qrPath = getQrPath()
  const forceRescan = args.includes("--rescan")
  const forceSetup = args.includes("--setup") || forceRescan
  const port = Number(options.port ?? process.env.WACC_PORT ?? config.dashboardPort)
  const openDashboard = options.openDashboard ?? (!desktop && config.openDashboardOnStart)
  let setupPromise = null
  let setupController = null
  let setupGeneration = 0

  const restoreEnv = () => {
    if (!options.dataDir) return
    if (previousDataDir === undefined) delete process.env.WACC_DATA_DIR
    else process.env.WACC_DATA_DIR = previousDataDir
  }

  if (forceRescan) {
    console.log("Rescan requested: clearing WhatsApp session so you can scan the QR code again...")
    await services.resetWhatsAppSession(sessionDir)
  }

  if (!desktop && (forceSetup || !config.watchedGroups.length)) {
    if (forceSetup) {
      console.log(forceRescan ? "Scan the new QR code, then choose groups again." : "Setup mode enabled. Reconfiguring watched groups...")
    }
    config = await services.runFirstSetup({
      config,
      saveConfig,
      sessionDir,
      qrPath,
    })

    if (!config.watchedGroups.length) {
      console.log("No watched groups configured. Exiting.")
      restoreEnv()
      return { exitCode: 0, url: "", shutdown: async () => {} }
    }
  }

  const setupState = {
    onboardingRequired: desktop && (forceSetup || !config.watchedGroups.length),
    setupPhase: desktop && (forceSetup || !config.watchedGroups.length) ? "waiting_for_qr" : "ready",
    qrAvailable: false,
    error: "",
  }

  const state = {
    connected: false,
    knownGroups: mergeGroups(config.knownGroups, config.watchedGroups),
    watchedGroups: config.watchedGroups,
    keywordMode: config.keywordMode,
    keywords: config.keywords,
    pulseEnabled: config.pulseEnabled,
    pulseMode: config.pulseMode,
    pulseKeywords: config.pulseKeywords,
    flashMode: config.pulseMode,
    groupKeywords: config.groupKeywords,
    webhooks: config.webhooks,
    hasGroupPin: Boolean(config.groupPinHash),
    messageFontSize: config.messageFontSize,
    showImages: config.showImages,
    desktopApp: desktop,
    minimizeToTray: config.minimizeToTray,
    secondScreenEnabled: config.secondScreenEnabled,
    secondScreenMonitor: config.secondScreenMonitor,
    dashboardPort: config.dashboardPort,
    screens: [],
    secondScreenOpen: false,
    mainFullscreen: false,
    messages: [],
  }

  let watchedById = new Map(state.watchedGroups.map((group) => [group.id, group.name]))

  const emit = (event) => {
    if (options.onEvent) options.onEvent(event)
    if (dashboard && !SHELL_ONLY_EVENTS.has(event.type)) dashboard.broadcast(event)
  }

  const emitDesktopSettings = () => {
    emit({
      type: "desktop-settings",
      minimizeToTray: config.minimizeToTray,
      secondScreenEnabled: config.secondScreenEnabled,
      secondScreenMonitor: config.secondScreenMonitor,
    })
  }

  const updateSetup = (patch) => {
    Object.assign(setupState, patch)
    emit({ type: "setup-status", payload: { ...setupState } })
  }

  const applyConfigToState = (nextConfig) => {
    config = nextConfig
    state.knownGroups = mergeGroups(config.knownGroups, config.watchedGroups)
    state.keywordMode = config.keywordMode
    state.keywords = config.keywords
    state.pulseEnabled = config.pulseEnabled
    state.pulseMode = config.pulseMode
    state.pulseKeywords = config.pulseKeywords
    state.flashMode = config.pulseMode
    state.groupKeywords = config.groupKeywords
    state.webhooks = config.webhooks
    state.hasGroupPin = Boolean(config.groupPinHash)
    state.messageFontSize = config.messageFontSize
    state.showImages = config.showImages
    state.minimizeToTray = config.minimizeToTray
    state.secondScreenEnabled = config.secondScreenEnabled
    state.secondScreenMonitor = config.secondScreenMonitor
    state.dashboardPort = config.dashboardPort
    state.watchedGroups = config.watchedGroups
    watchedById = new Map(config.watchedGroups.map((group) => [group.id, group.name]))
  }

  async function refreshGroups() {
    const generation = setupGeneration
    updateSetup({ setupPhase: "fetching_groups", error: "" })
    const groups = bridge?.listGroups ? await bridge.listGroups() : await services.listWhatsAppGroups({ sessionDir })
    if (generation !== setupGeneration) return { knownGroups: [], watchedGroups: [] }
    const next = await saveConfig(normalizeConfig({
      ...config,
      knownGroups: mergeGroups(config.knownGroups, groups),
    }))
    applyConfigToState(next)
    updateSetup({ setupPhase: "groups_ready", error: "" })
    emit({ type: "groups-updated", payload: { knownGroups: state.knownGroups, watchedGroups: state.watchedGroups } })
    return { knownGroups: state.knownGroups, watchedGroups: state.watchedGroups }
  }

  async function beginWebSetup({ resetSession = false } = {}) {
    if (setupPromise) return setupPromise
    setupPromise = (async () => {
      try {
        if (resetSession) await services.resetWhatsAppSession(sessionDir)
        setupController = new AbortController()
        const generation = setupGeneration
        updateSetup({ onboardingRequired: true, setupPhase: "waiting_for_qr", qrAvailable: false, error: "" })
        await services.setupWhatsAppSession({
          sessionDir,
          qrFilePath: qrPath,
          printQr: false,
          signal: setupController.signal,
          onQr: async () => {
            if (generation !== setupGeneration) return
            updateSetup({ onboardingRequired: true, setupPhase: "waiting_for_scan", qrAvailable: true, error: "" })
            emit({ type: "qr-updated", payload: { url: "/api/setup/qr.png" } })
          },
        })
        if (generation !== setupGeneration) return
        updateSetup({ setupPhase: "connected", qrAvailable: false, error: "" })
        return await refreshGroups()
      } catch (error) {
        if (!setupController?.signal.aborted) updateSetup({ setupPhase: "error", error: errorMessage(error) })
        throw error
      } finally {
        setupPromise = null
      }
    })()
    setupPromise.catch(() => {})
    return setupPromise
  }

  async function stopBridge() {
    if (!bridge) return
    await bridge.stop()
    bridge = null
  }

  async function startBridgeIfNeeded({ waitUntilReady = false } = {}) {
    if (bridge || !state.watchedGroups.length) return
    const generation = setupGeneration
    bridge = new services.WhatsAppBridge({
      sessionDir,
      mediaDir,
      onConnectionChange: (connected) => {
        state.connected = connected
        if (dashboard) dashboard.broadcast({ type: "state", payload: { ...state } })
      },
      onMessage: (incoming) => {
        if (generation !== setupGeneration) return
        if (!watchedById.has(incoming.chatId)) return

        const message = {
          ...incoming,
          groupName: watchedById.get(incoming.chatId),
        }

        state.knownGroups = mergeGroups(state.knownGroups, [{ id: incoming.chatId, name: message.groupName }])

        void dispatchWebhooks(message)

        state.messages = [...state.messages, message].slice(-500)
        dashboard.broadcast({
          type: "new-message",
          payload: {
            message,
            flash: shouldFlashMessage(message, state),
          },
        })
      },
    })
    await bridge.start()
    if (waitUntilReady) await bridge.waitUntilReady()
    else bridge.waitUntilReady().catch((error) => {
      LOG.warn({ err: error }, "WhatsApp bridge did not become ready")
    })
  }

  async function dispatchWebhooks(message) {
    const rules = Array.isArray(config.webhooks) ? config.webhooks : []
    if (!rules.length || typeof services.fetch !== "function") return

    for (const rule of rules) {
      if (!webhookMatchesMessage(rule, message)) continue
      try {
        await services.fetch(...buildWebhookRequest(rule, message))
      } catch (error) {
        LOG.warn({ err: error, webhook: rule.name || rule.id }, "Webhook call failed")
      }
    }
  }

  dashboard = createDashboardServer({
    port,
    host,
    mediaDir,
    qrPath,
    getState: () => ({ ...state }),
    verifyGroupPin: (pin) => Boolean(config.groupPinHash) && verifyPin(pin, config.groupPinHash),
    getDesktopStatus: () => ({
      ...setupState,
      onboardingRequired: setupState.onboardingRequired || (desktop && !state.connected),
      setupPhase: setupState.setupPhase === "ready" && desktop && !state.connected
        ? "disconnected"
        : setupState.setupPhase,
      dashboardUrl: dashboard?.url || "",
    }),
    onRefreshGroups: async (incoming = {}) => {
      if (!config.groupPinHash || !verifyPin(String(incoming.pin || "").trim(), config.groupPinHash)) {
        throw forbidden("PIN required to refresh groups")
      }
      return refreshGroups()
    },
    onCompleteOnboarding: async (incoming) => {
      if (config.groupPinHash && !verifyPin(String(incoming.groupPinAuth || "").trim(), config.groupPinHash)) {
        throw forbidden("PIN required to update groups")
      }
      if (!config.groupPinHash) throw badRequest("Create a PIN before selecting groups")
      const watchedGroups = Array.isArray(incoming.watchedGroups) ? incoming.watchedGroups : []
      const next = await saveConfig(normalizeConfig({
        ...config,
        knownGroups: mergeGroups(config.knownGroups, watchedGroups),
        watchedGroups,
      }))
      applyConfigToState(next)
      updateSetup({ onboardingRequired: false, setupPhase: "ready", error: "" })
      if (state.watchedGroups.length) await startBridgeIfNeeded({ waitUntilReady: false })
      dashboard.broadcast({ type: "state", payload: { ...state } })
      return { ...state }
    },
    onRescan: async (incoming = {}) => {
      if (config.groupPinHash && !verifyPin(String(incoming.groupPinAuth || incoming.pin || "").trim(), config.groupPinHash)) {
        throw forbidden("PIN required to reconnect WhatsApp")
      }
      await stopBridge()
      const next = await saveConfig(normalizeConfig({ ...config, watchedGroups: [] }))
      applyConfigToState(next)
      void beginWebSetup({ resetSession: true })
      return { ok: true, ...setupState }
    },
    onLogout: async () => {
      await stopBridge()
      await services.resetWhatsAppSession(sessionDir)
      const next = await saveConfig(normalizeConfig({ ...config, watchedGroups: [] }))
      applyConfigToState(next)
      updateSetup({ onboardingRequired: true, setupPhase: "logged_out", qrAvailable: false, error: "" })
      return { ok: true, ...setupState }
    },
    onForgotPin: async () => {
      setupGeneration += 1
      setupController?.abort()
      if (setupPromise) await setupPromise.catch(() => {})
      try { if (bridge?.logout) await bridge.logout() } catch (error) { LOG.warn({ err: error }, "Remote logout unavailable; clearing local credentials") }
      await stopBridge()
      await services.resetWhatsAppSession(sessionDir)
      await fs.rm(mediaDir, { recursive: true, force: true })
      await fs.rm(qrPath, { force: true })
      state.messages = []
      const next = await saveConfig(normalizeConfig({
        ...config,
        watchedGroups: [],
        groupPinHash: "",
        knownGroups: [],
        groupKeywords: {},
        webhooks: [],
      }))
      applyConfigToState(next)
      updateSetup({ onboardingRequired: true, setupPhase: "logged_out", qrAvailable: false, error: "" })
      dashboard.broadcast({ type: "state", payload: { ...state } })
      void beginWebSetup({ resetSession: false })
      return { ok: true, ...setupState }
    },
    onUnlockGroups: async (incoming) => {
      const pin = typeof incoming?.pin === "string" ? incoming.pin.trim() : ""
      if (!config.groupPinHash || !verifyPin(pin, config.groupPinHash)) {
        const error = new Error("Invalid PIN")
        error.statusCode = 403
        throw error
      }

      return {
        knownGroups: mergeGroups(config.knownGroups, config.watchedGroups),
        watchedGroups: config.watchedGroups,
        groupKeywords: config.groupKeywords,
      }
    },
    onUpdateSettings: async (incoming) => {
      const pinNewRaw = typeof incoming.groupPinNew === "string" ? incoming.groupPinNew.trim() : ""
      const wantsPinChange = pinNewRaw.length > 0
      const pinCurrent = typeof incoming.groupPinCurrent === "string" ? incoming.groupPinCurrent.trim() : ""
      const pinAuth = typeof incoming.groupPinAuth === "string" ? incoming.groupPinAuth.trim() : ""
      const isGroupsUpdate = Array.isArray(incoming.watchedGroups) || isObject(incoming.groupKeywords)

      if (config.groupPinHash && wantsPinChange && !verifyPin(pinCurrent, config.groupPinHash)) {
        throw badRequest("Current PIN is incorrect")
      }
      if (wantsPinChange && pinNewRaw && !/^\d{4,8}$/.test(pinNewRaw)) {
        throw badRequest("PIN must be 4-8 digits")
      }
      if (config.groupPinHash && isGroupsUpdate && !verifyPin(pinAuth, config.groupPinHash)) {
        throw forbidden("PIN required to update groups")
      }

      if (config.groupPinHash && !verifyPin(pinAuth || pinCurrent, config.groupPinHash)) {
        throw forbidden("Unlock with your PIN before changing settings")
      }
      if (!config.groupPinHash && !wantsPinChange) throw badRequest("Create a PIN first")
      const portChange = parsePortChange(incoming.dashboardPort, config.dashboardPort)
      const patch = Object.fromEntries(Object.entries(incoming).filter(([, value]) => value !== undefined))
      const next = normalizeConfig({
        ...config,
        ...Object.fromEntries(['keywordMode', 'keywords', 'pulseEnabled', 'pulseMode', 'pulseKeywords', 'groupKeywords', 'webhooks', 'messageFontSize', 'showImages', 'minimizeToTray', 'secondScreenEnabled', 'secondScreenMonitor'].filter(key => key in patch).map(key => [key, patch[key]])),
        knownGroups: mergeGroups(config.knownGroups, incoming.watchedGroups),
        dashboardPort: portChange ?? config.dashboardPort,
        groupPinHash: wantsPinChange
          ? (pinNewRaw ? hashPin(pinNewRaw) : "")
          : config.groupPinHash,
        watchedGroups: Array.isArray(incoming.watchedGroups)
          ? incoming.watchedGroups
          : config.watchedGroups,
      })

      applyConfigToState(await saveConfig(next))
      emitDesktopSettings()
      if (state.watchedGroups.length) await startBridgeIfNeeded({ waitUntilReady: false })
      // The desktop shell restarts the backend on the new port once this response is sent.
      if (desktop && portChange) setTimeout(() => emit({ type: "restart-backend", port: portChange }), 250)
      return { ...state, portChanged: Boolean(portChange), restarting: Boolean(desktop && portChange) }
    },
    onOpenBrowser: async () => {
      openInBrowser(`${dashboard.url}/?display=1`)
      return { ok: true }
    },
    onFullscreen: async ({ open } = {}) => {
      if (!desktop) throw badRequest("Fullscreen is handled by the browser")
      emit({ type: "main-fullscreen", open: Boolean(open) })
      return { ok: true }
    },
    onSecondScreen: async ({ open, monitor } = {}) => {
      emit({ type: "second-screen", open: Boolean(open), monitor: monitor ?? config.secondScreenMonitor })
      return { ok: true }
    },
    onHideWindow: desktop
      ? async () => {
          emit({ type: "hide-main" })
          return { ok: true }
        }
      : null,
    shutdownToken: options.shutdownToken || "",
    onShutdownRequest: options.shutdownToken
      ? async () => {
          // A newer copy of the app is taking over this port. Exit once the response is sent.
          setTimeout(() => {
            void shutdown("takeover").finally(() => process.exit(0))
          }, 50)
          return { ok: true }
        }
      : null,
  })

  await dashboard.ready
  emit({ type: "ready", url: dashboard.url })
  emitDesktopSettings()

  if (openDashboard) {
    openInBrowser(dashboard.url)
  }

  if (desktop && setupState.onboardingRequired) {
    void beginWebSetup()
  } else {
    await startBridgeIfNeeded({ waitUntilReady: !desktop })
  }

  if (!desktop) {
    console.log("Whatapp Command Center is running.")
    console.log(`Dashboard: ${dashboard.url}`)
  }

  let shutdownPromise = null
  const shutdown = (signal = "manual") => {
    shutdownPromise ||= runShutdown(signal)
    return shutdownPromise
  }
  const runShutdown = async (signal) => {
    LOG.info({ signal }, "Shutting down")
    setupGeneration += 1
    setupController?.abort()
    await stopBridge()
    if (dashboard) await dashboard.close()
    restoreEnv()
  }

  if (options.installSignalHandlers) {
    process.on("SIGINT", () => {
      void shutdown("SIGINT").finally(() => process.exit(0))
    })
    process.on("SIGTERM", () => {
      void shutdown("SIGTERM").finally(() => process.exit(0))
    })
  }

  const handleDesktopMessage = (message) => {
    if (!isObject(message)) return
    if (message.type === "screens") {
      state.screens = normalizeScreens(message.screens)
    } else if (message.type === "second-screen-state") {
      state.secondScreenOpen = Boolean(message.open)
    } else if (message.type === "main-fullscreen-state") {
      state.mainFullscreen = Boolean(message.open)
    } else {
      return
    }
    dashboard.broadcast({ type: "state", payload: { ...state } })
  }

  return {
    url: dashboard.url,
    dashboard,
    state,
    shutdown,
    handleDesktopMessage,
  }
}

// Events meant only for the desktop shell reading stdout, not for dashboard clients.
const SHELL_ONLY_EVENTS = new Set(["ready", "desktop-settings", "second-screen", "main-fullscreen", "hide-main", "restart-backend"])

function parsePortChange(value, current) {
  if (value === undefined || value === null || value === "") return null
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw badRequest("Port must be a whole number from 1024 to 65535")
  return port === current ? null : port
}

function normalizeScreens(input) {
  if (!Array.isArray(input)) return []
  return input
    .filter(isObject)
    .map((screen) => ({
      name: String(screen.name || "").trim(),
      width: Number(screen.width) || 0,
      height: Number(screen.height) || 0,
      primary: Boolean(screen.primary),
    }))
}

function webhookMatchesMessage(rule, message) {
  if (!rule || rule.enabled === false || !rule.url) return false
  if (rule.triggerType === "sender") {
    return normalizeText(message.sender) === normalizeText(rule.sender)
  }
  if (rule.triggerType === "keyword") {
    const keyword = String(rule.keyword || "")
    const text = String(message.text || "")
    if (!keyword) return false
    if (rule.keywordIsRegex) {
      try {
        return new RegExp(keyword, "i").test(text)
      } catch {
        return false
      }
    }
    return text.toLowerCase().includes(keyword.toLowerCase())
  }
  return true
}

function buildWebhookRequest(rule, message) {
  const captures = extractWebhookCaptures(rule.regex, message.text)
  const vars = webhookVariables(message, captures)
  const method = String(rule.method || "POST").toUpperCase()
  const headers = {}
  for (const [key, value] of Object.entries(rule.headers || {})) {
    headers[renderTemplate(key, vars)] = renderTemplate(value, vars)
  }

  const options = { method, headers }
  if (!["GET", "DELETE"].includes(method)) {
    if (rule.sendEntireMessage || !String(rule.bodyTemplate || "").trim()) {
      if (!hasHeader(headers, "content-type")) headers["content-type"] = "application/json"
      options.body = JSON.stringify({ ...message, webhook: { id: rule.id, name: rule.name || "" } })
    } else {
      options.body = renderTemplate(rule.bodyTemplate, vars)
    }
  }

  return [renderTemplate(rule.url, vars), options]
}

function extractWebhookCaptures(pattern, text) {
  if (!pattern) return {}
  try {
    const match = new RegExp(pattern).exec(String(text || ""))
    if (!match) return {}
    const captures = { match: match[0] }
    match.slice(1).forEach((value, index) => {
      captures[`match${index + 1}`] = value || ""
    })
    if (match.groups) {
      for (const [key, value] of Object.entries(match.groups)) captures[key] = value || ""
    }
    return captures
  } catch {
    return {}
  }
}

function webhookVariables(message, captures) {
  const attachment = message.attachment || {}
  return {
    messageId: message.id || "",
    id: message.id || "",
    text: message.text || "",
    sender: message.sender || "",
    chatId: message.chatId || "",
    groupName: message.groupName || "",
    timestamp: message.ts ? new Date(message.ts).toISOString() : "",
    ts: message.ts || "",
    attachmentUrl: attachment.url || message.imageUrl || "",
    attachmentName: attachment.fileName || "",
    attachmentMimeType: attachment.mimeType || "",
    ...captures,
  }
}

function renderTemplate(template, vars) {
  return String(template || "").replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key) =>
    encodeTemplateValue(vars[key])
  )
}

function encodeTemplateValue(value) {
  if (value === undefined || value === null) return ""
  return String(value)
}

function hasHeader(headers, name) {
  const target = String(name || "").toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === target)
}

function normalizeText(value) {
  return String(value || "").trim().toLowerCase()
}

function openInBrowser(url) {
  if (process.env.WACC_OPEN_DASHBOARD === "0") return

  const cmd = process.platform === "darwin"
    ? `open "${url}"`
    : process.platform === "win32"
      ? `start "" "${url}"`
      : `xdg-open "${url}"`

  exec(cmd, (error) => {
    if (error) {
      LOG.warn({ err: error }, "Could not auto-open dashboard")
    }
  })
}

function messageMatchesFilter(message, keywordMode, keywords) {
  if (keywordMode?.keywordMode) {
    const enabled = keywordMode.keywordMode === "keywords"
    const list = getKeywordsForMessage(message, keywordMode)
    return matchesKeywords(message, list, enabled)
  }
  return matchesKeywords(message, keywords, keywordMode === "keywords")
}

function shouldFlashMessage(message, state) {
  if (!state.pulseEnabled) return false
  if (state.pulseMode !== "keywords") return true
  const list = Array.isArray(state.pulseKeywords) ? state.pulseKeywords : []
  if (list.length === 0) return false
  return matchesKeywords(message, list, true)
}

function getKeywordsForMessage(message, state) {
  const groupId = String(message?.chatId || "")
  const groupSpecific = state?.groupKeywords?.[groupId]
  if (Array.isArray(groupSpecific) && groupSpecific.length > 0) return groupSpecific
  return Array.isArray(state?.keywords) ? state.keywords : []
}

function matchesKeywords(message, keywords, enabled) {
  if (!enabled) return true
  const list = Array.isArray(keywords) ? keywords : []
  if (list.length === 0) return true
  const text = String(message?.text || "").toLowerCase()
  return list.some((keyword) => text.includes(String(keyword).toLowerCase()))
}

function mergeGroups(...lists) {
  const byId = new Map()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const group of list) {
      if (!group || typeof group !== "object") continue
      const id = String(group.id || "").trim()
      if (!id) continue
      const name = String(group.name || "").trim()
      const current = byId.get(id)
      if (!current) {
        byId.set(id, { id, name: name || id })
      } else if (name && (current.name === current.id || !current.name)) {
        byId.set(id, { id, name })
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name))
}

function isObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function hashPin(pin) {
  const salt = randomBytes(16).toString("hex")
  const hash = scryptSync(pin, salt, 32).toString("hex")
  return `${salt}:${hash}`
}

function verifyPin(pin, storedHash) {
  if (!pin || !storedHash || !storedHash.includes(":")) return false
  const [salt, expectedHex] = storedHash.split(":")
  if (!salt || !expectedHex) return false
  const actualHex = scryptSync(pin, salt, 32).toString("hex")
  const expected = Buffer.from(expectedHex, "hex")
  const actual = Buffer.from(actualHex, "hex")
  if (expected.length !== actual.length) return false
  return timingSafeEqual(expected, actual)
}

function badRequest(message) {
  const error = new Error(message)
  error.statusCode = 400
  return error
}

function forbidden(message) {
  const error = new Error(message)
  error.statusCode = 403
  return error
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
