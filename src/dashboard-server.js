import fs from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { timingSafeEqual } from "node:crypto"
import { WebSocketServer } from "ws"
import { groupSlug, matchesDisplay, publicState, subscriptionFromUrl } from "./feed-filter.js"

const MEDIA_FILENAME_REG = /^[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,12}$/

export function createDashboardServer({
  port,
  host = "0.0.0.0",
  mediaDir,
  qrPath = "",
  getState,
  getDesktopStatus = () => ({ onboardingRequired: false, setupPhase: "ready" }),
  onUpdateSettings,
  onUnlockGroups,
  onRefreshGroups = null,
  onCompleteOnboarding = null,
  onRescan = null,
  onLogout = null,
  onForgotPin = null,
  onOpenBrowser = null,
  onSecondScreen = null,
  onFullscreen = null,
  onHideWindow = null,
  shutdownToken = "",
  onShutdownRequest = null,
  verifyGroupPin = () => false,
}) {
  const clients = new Set()

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    const management = url.pathname === '/settings' || url.pathname === '/onboarding' ||
      (url.pathname.startsWith('/api/') && !['/api/state', '/api/messages'].includes(url.pathname) && !url.pathname.startsWith('/api/media/'))
    if (management && !local) return sendJson(res, 403, { error: 'Manage the connection on the host computer.' })
    if (req.method === 'POST' && req.headers.origin && req.headers.origin !== url.origin) {
      return sendJson(res, 403, { error: 'Cross-origin changes are not allowed.' })
    }
    const authorized = local && verifyGroupPin(String(req.headers['x-group-pin'] || ''))
    const readOnlyApi = ['/api/messages', '/api/state', '/api/display-links'].includes(url.pathname) || url.pathname.startsWith('/api/media/')
    const allowedOrigins = (process.env.WACC_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(value => value && value !== '*')
    if (readOnlyApi && !authorized && allowedOrigins.includes(req.headers.origin)) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin)
      res.setHeader('Vary', 'Origin')
    }
    if (req.method === 'OPTIONS' && readOnlyApi) {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, OPTIONS' })
      return res.end()
    }
    const subscription = subscriptionFromUrl(url)
    const viewState = () => publicState(getState(), subscription)
    if (req.method === 'GET' && (url.pathname === '/web' || url.pathname.startsWith('/web/'))) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end(renderDashboardHtml())
    }
    if (req.method === 'GET' && url.pathname === '/api/messages') {
      return sendJson(res, 200, { messages: viewState().messages, subscription })
    }
    if (req.method === 'GET' && url.pathname === '/api/display-links') {
      const address = server.address()
      const port = address?.port
      const networkUrls = Object.values(os.networkInterfaces()).flat().filter(item => item && item.family === 'IPv4' && !item.internal).map(item => `http://${item.address}:${port}`)
      const groups = getState().watchedGroups || []
      return sendJson(res, 200, { networkUrls, groups: groups.map((group) => {
        const slug = groupSlug(group)
        const selector = groups.filter(item => groupSlug(item) === slug).length === 1 ? slug : group.id
        return { ...group, path: '/web/' + encodeURIComponent(selector) }
      }) })
    }

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const desktopStatus = getDesktopStatus()
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      })
      res.end(local && desktopStatus.onboardingRequired && url.searchParams.get("display") !== "1"
        ? renderOnboardingHtml(publicState(getState()))
        : renderDashboardHtml())
      return
    }

    if (req.method === "GET" && url.pathname === "/settings") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      })
      res.end(renderSettingsHtml())
      return
    }

    if (req.method === "GET" && url.pathname === "/onboarding") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      })
      res.end(renderOnboardingHtml(publicState(getState())))
      return
    }

    if (req.method === "GET" && url.pathname === "/api/desktop/status") {
      sendJson(res, 200, {
        ...getDesktopStatus(),
        state: authorized ? getState() : viewState(),
      })
      return
    }

    if (req.method === "GET" && url.pathname === "/api/setup/qr.png") {
      if (!qrPath || (getState().hasGroupPin && !authorized)) {
        res.writeHead(404, { "Content-Type": "text/plain", "Cache-Control": "no-store" })
        res.end("Not found")
        return
      }
      try {
        const buf = await fs.readFile(qrPath)
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        })
        res.end(buf)
      } catch (err) {
        if (err?.code === "ENOENT") {
          res.writeHead(404, { "Content-Type": "text/plain", "Cache-Control": "no-store" })
          res.end("Not found")
        } else {
          res.writeHead(500, { "Content-Type": "text/plain", "Cache-Control": "no-store" })
          res.end("Error")
        }
      }
      return
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      })
      res.end(JSON.stringify(authorized ? getState() : viewState()))
      return
    }

    if (req.method === "POST" && url.pathname === "/api/groups/refresh") {
      if (!onRefreshGroups) {
        sendJson(res, 501, { error: "Group refresh is not available." })
        return
      }
      try {
        const result = await onRefreshGroups(await readJsonBody(req))
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/onboarding/groups") {
      if (!onCompleteOnboarding) {
        sendJson(res, 501, { error: "Onboarding is not available." })
        return
      }
      try {
        const result = await onCompleteOnboarding(await readJsonBody(req))
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/desktop/rescan") {
      if (!onRescan) {
        sendJson(res, 501, { error: "Rescan is not available." })
        return
      }
      try {
        const result = await onRescan(await readJsonBody(req))
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/desktop/logout") {
      if (!onLogout) {
        sendJson(res, 501, { error: "Logout is not available." })
        return
      }
      try {
        const result = await onLogout(await readJsonBody(req))
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/groups/forgot-pin") {
      if (!onForgotPin) {
        sendJson(res, 501, { error: "PIN reset is not available." })
        return
      }
      try {
        const result = await onForgotPin(await readJsonBody(req))
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/desktop/fullscreen") {
      if (!onFullscreen) {
        sendJson(res, 400, { error: "Fullscreen is only handled here in the desktop app." })
        return
      }
      try {
        sendJson(res, 200, await onFullscreen(await readJsonBody(req)))
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/desktop/second-screen") {
      if (!onSecondScreen) {
        sendJson(res, 400, { error: "The second screen is only available in the desktop app." })
        return
      }
      try {
        sendJson(res, 200, await onSecondScreen(await readJsonBody(req)))
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/desktop/hide") {
      if (!onHideWindow) {
        sendJson(res, 400, { error: "Hiding to the tray is only available in the desktop app." })
        return
      }
      try {
        sendJson(res, 200, await onHideWindow(await readJsonBody(req)))
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/desktop/shutdown") {
      if (!onShutdownRequest || !tokenMatches(req.headers["x-wacc-shutdown-token"], shutdownToken)) {
        sendJson(res, 403, { error: "Not allowed." })
        return
      }
      sendJson(res, 200, await onShutdownRequest())
      return
    }

    if (req.method === "POST" && url.pathname === "/api/desktop/open-browser") {
      if (!onOpenBrowser) {
        sendJson(res, 501, { error: "Open browser is not available." })
        return
      }
      try {
        const result = await onOpenBrowser(await readJsonBody(req))
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: errorMessage(error) })
      }
      return
    }

    if (req.method === "POST" && url.pathname === "/api/settings") {
      let incoming = {}
      try {
        const raw = await readBody(req)
        incoming = raw ? JSON.parse(raw) : {}
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Invalid JSON payload" }))
        return
      }

      let updated
      try {
        updated = await onUpdateSettings(incoming)
      } catch (error) {
        res.writeHead(error?.statusCode || 400, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        return
      }
      broadcast({ type: "state", payload: updated })
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      })
      res.end(JSON.stringify(updated))
      return
    }

    if (req.method === "POST" && url.pathname === "/api/groups/unlock") {
      let incoming = {}
      try {
        const raw = await readBody(req)
        incoming = raw ? JSON.parse(raw) : {}
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Invalid JSON payload" }))
        return
      }

      try {
        const result = await onUnlockGroups(incoming)
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        })
        res.end(JSON.stringify(result))
      } catch (error) {
        res.writeHead(error?.statusCode || 403, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
      return
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/media/")) {
      const filename = decodeURIComponent(url.pathname.slice("/api/media/".length))
      if (!MEDIA_FILENAME_REG.test(filename) || filename.includes("..")) {
        res.writeHead(400, { "Content-Type": "text/plain" })
        res.end("Bad request")
        return
      }
      const filePath = mediaDir ? path.join(mediaDir, filename) : null
      if (!filePath) {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("Not found")
        return
      }
      try {
        const buf = await fs.readFile(filePath)
        const ext = path.extname(filename).toLowerCase()
        const contentType = contentTypeFromFilename(filename)
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Disposition": `inline; filename="${filename.replace(/"/g, "")}"`,
        })
        res.end(buf)
      } catch (err) {
        if (err?.code === "ENOENT") {
          res.writeHead(404, { "Content-Type": "text/plain" })
          res.end("Not found")
        } else {
          res.writeHead(500, { "Content-Type": "text/plain" })
          res.end("Error")
        }
      }
      return
    }

    res.writeHead(404, { "Content-Type": "text/plain" })
    res.end("Not found")
  })

  const wss = new WebSocketServer({ noServer: true })

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
    if (url.pathname !== "/ws") {
      socket.destroy()
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.subscription = subscriptionFromUrl(url)
      wss.emit("connection", ws)
    })
  })

  wss.on("connection", (ws) => {
    clients.add(ws)
    ws.send(JSON.stringify({ type: "state", payload: publicState(getState(), ws.subscription) }))

    ws.on("close", () => {
      clients.delete(ws)
    })
  })

  function broadcast(message) {
    for (const ws of clients) {
      if (ws.readyState !== 1) continue
      let event = message
      if (message.type === 'new-message') {
        if (!matchesDisplay(message.payload.message, ws.subscription, getState())) continue
      } else if (message.type === 'state') {
        event = { type: 'state', payload: publicState(message.payload, ws.subscription) }
      } else if (message.type === 'groups-updated') {
        event = { type: 'state', payload: publicState(getState(), ws.subscription) }
      } else if (message.type !== 'setup-status') continue
      ws.send(JSON.stringify(event))
    }
  }

  let readyResolve
  let readyReject
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })
  let listenError = null

  server.listen(port, host, () => {
    const url = getServerUrl()
    console.log(`Dashboard running at ${url}`)
    readyResolve()
  })

  server.on("error", (err) => {
    listenError = err
    readyReject(err)
    if (err.code === "EADDRINUSE") {
      console.error(`Port ${port} is already in use. Change it in Settings or stop the other process.`)
    } else {
      console.error("Dashboard server error:", err.message)
    }
  })

  return {
    close: () => new Promise((resolve, reject) => {
      for (const ws of clients) ws.terminate()
      wss.close(() => {
        server.close((error) => {
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error)
          else resolve()
        })
      })
    }),
    broadcast,
    ready,
    address: () => server.address(),
    get url() {
      if (listenError) return ""
      return getServerUrl()
    },
  }

  function getServerUrl() {
    const address = server.address()
    const actualPort = typeof address === "object" && address ? address.port : port
    const urlHost = host === "0.0.0.0" ? "localhost" : host
    return `http://${urlHost}:${actualPort}`
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function tokenMatches(given, expected) {
  if (typeof given !== "string" || !expected) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readJsonBody(req) {
  const raw = await readBody(req)
  if (!raw) return {}
  return JSON.parse(raw)
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store, no-cache, must-revalidate",
  })
  res.end(JSON.stringify(payload))
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function contentTypeFromFilename(filename) {
  const ext = path.extname(filename).toLowerCase()
  if (ext === ".png") return "image/png"
  if (ext === ".gif") return "image/gif"
  if (ext === ".webp") return "image/webp"
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg"
  if (ext === ".pdf") return "application/pdf"
  if (ext === ".txt") return "text/plain; charset=utf-8"
  if (ext === ".mp4") return "video/mp4"
  if (ext === ".mp3") return "audio/mpeg"
  if (ext === ".ogg") return "audio/ogg"
  if (ext === ".docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  if (ext === ".xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  if (ext === ".pptx") return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  return "application/octet-stream"
}

// Stroke icons (Lucide, ISC licensed) shared by every page.
const ICON_PATHS = {
  message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  phone: '<rect width="14" height="20" x="5" y="2" rx="2"/><path d="M12 18h.01"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  bellOff: '<path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5"/><path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path d="m2 2 20 20"/>',
  minimize: '<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>',
  maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  filter: '<path d="M22 3H2l8 9.46V19l4 2v-8.54z"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  monitor: '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  unlock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  reset: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  webhook: '<path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2"/><path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06"/><path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  qr: '<rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/><path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
}

function icon(name, className = "ico") {
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`
}

// Design tokens and controls shared by the display, setup and settings pages.
function baseStyles() {
  return `
    :root {
      --bg: #0a0e0c;
      --surface: #131916;
      --surface-2: #1a221e;
      --surface-3: #0e1311;
      --line: #25302b;
      --line-strong: #3a4842;
      --text: #f4f7f5;
      --muted: #a6b3ad;
      --accent: #25d366;
      --accent-hover: #3fe07c;
      --accent-ink: #03140a;
      --accent-soft: rgba(37,211,102,0.14);
      --info: #5cb8ff;
      --info-soft: rgba(92,184,255,0.14);
      --warn: #f6c453;
      --warn-soft: rgba(246,196,83,0.14);
      --violet: #b197fc;
      --violet-soft: rgba(177,151,252,0.15);
      --danger: #ff6170;
      --danger-soft: rgba(255,97,112,0.14);
      --radius: 16px;
      --radius-sm: 12px;
      color-scheme: dark;
    }
    * { box-sizing: border-box; }
    html { font-size: 18px; }
    body {
      margin: 0;
      color: var(--text);
      background: var(--bg);
      font-family: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    h1, h2, h3 { margin: 0; letter-spacing: -0.01em; line-height: 1.2; }
    p { margin: 0; }
    .muted { color: var(--muted); }
    .hidden { display: none !important; }
    .ico { width: 1.3em; height: 1.3em; flex: 0 0 auto; }
    button, a.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      min-height: 52px;
      padding: 0 20px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--line-strong);
      background: var(--surface-2);
      color: var(--text);
      font: inherit;
      font-size: 1rem;
      font-weight: 700;
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
      transition: background 140ms ease, border-color 140ms ease, transform 80ms ease;
    }
    button:hover, a.btn:hover { background: #232d28; border-color: #4d5f56; }
    button:active, a.btn:active { transform: translateY(1px); }
    button:disabled { opacity: .55; cursor: not-allowed; }
    .primary, button.primary, a.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
    .primary:hover, button.primary:hover, a.btn.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
    .danger, button.danger { background: var(--danger-soft); border-color: rgba(255,97,112,0.45); color: #ffc4ca; }
    .danger:hover, button.danger:hover { background: rgba(255,97,112,0.24); border-color: var(--danger); }
    .ghost, a.btn.ghost, button.ghost { background: transparent; }
    input, select, textarea {
      width: 100%;
      min-height: 52px;
      padding: 0 16px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--line-strong);
      background: var(--surface-3);
      color: var(--text);
      font: inherit;
      font-size: 1rem;
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }
    textarea { padding: 12px 16px; min-height: 92px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .92rem; }
    input::placeholder, textarea::placeholder { color: #6f7e77; }
    input:focus, select:focus, textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 4px var(--accent-soft); }
    input[type="checkbox"] { width: 24px; height: 24px; min-height: 0; padding: 0; accent-color: var(--accent); flex: 0 0 auto; cursor: pointer; }
    :focus-visible { outline: 3px solid #7cc4ff; outline-offset: 3px; }
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 40px;
      padding: 0 14px;
      border-radius: 999px;
      border: 1px solid var(--line);
      background: var(--surface-2);
      color: var(--muted);
      font-size: .9rem;
      font-weight: 700;
      white-space: nowrap;
    }
    .chip .ico { width: 1.1em; height: 1.1em; }
    .chip.ok { background: var(--accent-soft); border-color: rgba(37,211,102,0.4); color: #86f2b2; }
    .chip.bad { background: var(--danger-soft); border-color: rgba(255,97,112,0.4); color: #ffb3bb; }
    .chip.warn { background: var(--warn-soft); border-color: rgba(246,196,83,0.4); color: #ffe09a; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: currentColor; flex: 0 0 auto; }
    .chip.ok .dot { box-shadow: 0 0 0 4px rgba(37,211,102,0.2); }
    .tile {
      display: inline-grid;
      place-items: center;
      width: 48px;
      height: 48px;
      border-radius: 14px;
      background: var(--accent-soft);
      color: var(--accent);
      flex: 0 0 auto;
    }
    .tile .ico { width: 26px; height: 26px; }
    .tile.info { background: var(--info-soft); color: var(--info); }
    .tile.warn { background: var(--warn-soft); color: var(--warn); }
    .tile.violet { background: var(--violet-soft); color: var(--violet); }
    .tile.danger { background: var(--danger-soft); color: var(--danger); }
    kbd { font: inherit; font-size: .78rem; padding: 2px 7px; border-radius: 6px; border: 1px solid currentColor; opacity: .75; }
    dialog {
      max-width: 480px;
      border-radius: var(--radius);
      padding: 28px;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--line-strong);
      box-shadow: 0 30px 80px rgba(0,0,0,0.6);
    }
    dialog::backdrop { background: rgba(0,0,0,0.65); backdrop-filter: blur(4px); }
    dialog h2 { font-size: 1.3rem; margin: 14px 0 10px; }
    dialog p { color: var(--muted); margin-bottom: 22px; }
    @media (prefers-reduced-motion: reduce) { *, body.flashing { animation: none !important; transition: none !important; } body.flashing { outline: 6px solid #e54655; outline-offset: -6px; } }
  `
}

function resetDialogHtml() {
  return `<dialog id="reset-dialog" aria-labelledby="reset-title">
    <span class="tile danger">${icon("reset")}</span>
    <h2 id="reset-title">Reset PIN and unlink WhatsApp?</h2>
    <p>This removes the linked account, saved groups, message history, attachments and webhooks. You’ll create a new PIN and scan a new QR code.</p>
    <form method="dialog" style="display:flex;gap:12px;justify-content:flex-end;flex-wrap:wrap"><button value="cancel" autofocus>Cancel</button><button value="reset" class="danger">${icon("trash")} Unlink and reset</button></form>
  </dialog>
  <script>
    function confirmReset() {
      const dialog = document.getElementById('reset-dialog');
      dialog.returnValue = '';
      dialog.showModal();
      return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'reset'), { once: true }));
    }
  </script>`
}

function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Whatapp Command Center</title>
  <style>
    ${baseStyles()}
    :root { --msg-size: 42px; }
    body {
      min-height: 100vh;
      background: radial-gradient(1200px 600px at 10% -10%, rgba(37,211,102,0.10), transparent 60%), radial-gradient(900px 500px at 110% 0%, rgba(92,184,255,0.08), transparent 60%), var(--bg);
      transition: background 120ms linear;
    }
    body.flashing { animation: bg-pulse 0.75s linear infinite; }
    @keyframes bg-pulse {
      0% { background: radial-gradient(circle at 20% 20%, #4a060f 0%, #220106 58%, #140003 100%); }
      50% { background: radial-gradient(circle at 20% 20%, #b80f24 0%, #5f0714 58%, #30020a 100%); }
      100% { background: radial-gradient(circle at 20% 20%, #4a060f 0%, #220106 58%, #140003 100%); }
    }
    .wrap {
      padding: 20px;
      display: grid;
      gap: 14px;
      grid-template-rows: auto auto auto minmax(0, 1fr);
      height: 100vh;
    }
    .bar {
      background: rgba(19,25,22,0.82);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      padding: 14px 16px;
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
      backdrop-filter: blur(12px);
    }
    .brand { display: flex; align-items: center; gap: 14px; margin-right: auto; min-width: 0; }
    .brand-copy { display: grid; gap: 2px; min-width: 0; }
    .title { font-size: 1.35rem; font-weight: 800; letter-spacing: -0.01em; }
    .group-names { color: var(--muted); font-size: .92rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 52vw; }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .controls { justify-content: space-between; }
    .btn-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    #link-status { color: var(--accent); font-weight: 700; }
    #link-status:empty { display: none; }
    details.bar { display: block; padding: 0; }
    details.bar summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 12px;
      min-height: 56px;
      padding: 0 18px;
      font-weight: 700;
      color: var(--muted);
    }
    details.bar summary::-webkit-details-marker { display: none; }
    details.bar summary .chev { margin-left: auto; transition: transform 160ms ease; }
    details.bar[open] summary .chev { transform: rotate(180deg); }
    details.bar summary:hover { color: var(--text); }
    .feed-form { display: grid; grid-template-columns: minmax(200px, 1fr) minmax(160px, 1fr) auto; gap: 12px; align-items: end; padding: 4px 18px 18px; }
    .feed-form label { display: grid; gap: 6px; font-size: .85rem; font-weight: 700; color: var(--muted); }
    #feed-link { grid-column: 1 / -1; color: var(--muted); font-size: .9rem; overflow-wrap: anywhere; }
    .messages {
      overflow-y: auto;
      border-radius: var(--radius);
      padding: 4px 4px 24px;
      display: grid;
      grid-auto-rows: max-content;
      gap: 14px;
      align-content: start;
    }
    .msg {
      --group: var(--accent);
      position: relative;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      padding: 18px 22px 20px 28px;
      background: linear-gradient(180deg, rgba(26,34,30,0.95), rgba(19,25,22,0.95));
    }
    .msg::before { content: ""; position: absolute; inset: -1px auto -1px -1px; width: 8px; border-radius: var(--radius) 0 0 var(--radius); background: var(--group); }
    .msg.fresh { animation: arrive 900ms ease-out; border-color: var(--group); }
    @keyframes arrive { from { transform: translateY(-8px); box-shadow: 0 0 0 6px color-mix(in srgb, var(--group) 35%, transparent); } to { transform: none; box-shadow: 0 0 0 0 transparent; } }
    .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 18px; color: var(--muted); font-size: 1rem; margin-bottom: 10px; }
    .group-tag { display: inline-flex; align-items: center; gap: 8px; padding: 4px 12px; border-radius: 999px; font-weight: 800; color: var(--group); background: color-mix(in srgb, var(--group) 15%, transparent); }
    .meta-item { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
    .meta-item .ico { width: 1.05em; height: 1.05em; opacity: .8; }
    .sender { color: var(--text); }
    .text {
      font-size: clamp(16px, var(--msg-size), 120px);
      line-height: 1.22;
      font-weight: 750;
      letter-spacing: -0.01em;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .msg-media { margin-top: 12px; display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
    .msg-thumb { position: relative; flex-shrink: 0; }
    .msg-thumb img.msg-thumb-img {
      display: block;
      max-width: 320px;
      max-height: 320px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--line);
      cursor: zoom-in;
    }
    .msg-thumb .download-btn {
      position: absolute;
      bottom: 8px;
      right: 8px;
      width: 40px;
      height: 40px;
      min-height: 0;
      padding: 0;
      border-radius: 10px;
      background: rgba(0,0,0,0.7);
      color: var(--text);
      border: none;
      display: grid;
      place-items: center;
    }
    .msg-thumb .download-btn:hover { background: var(--accent); color: var(--accent-ink); }
    .attachment-card {
      display: inline-flex;
      align-items: center;
      gap: 14px;
      min-width: min(380px, 100%);
      border: 1px solid var(--line-strong);
      border-radius: var(--radius-sm);
      background: var(--surface-3);
      padding: 12px 16px;
      color: var(--text);
      text-decoration: none;
    }
    .attachment-card:hover { border-color: var(--accent); }
    .attachment-card .tile { width: 44px; height: 44px; }
    .attachment-info { display: grid; gap: 2px; min-width: 0; }
    .attachment-name { font-weight: 800; overflow-wrap: anywhere; }
    .attachment-meta { color: var(--muted); font-size: .88rem; }
    .attachment-card > .ico { margin-left: auto; color: var(--muted); }
    .img-modal-overlay { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.92); z-index: 9999; align-items: center; justify-content: center; cursor: zoom-out; }
    .img-modal-overlay.open { display: flex; }
    .img-modal-content { max-width: 95vw; max-height: 95vh; object-fit: contain; pointer-events: none; border-radius: 8px; }
    .img-modal-close { position: absolute; top: 20px; right: 20px; width: 56px; height: 56px; padding: 0; border-radius: 50%; background: rgba(255,255,255,0.12); border: 1px solid rgba(255,255,255,0.25); pointer-events: auto; }
    .empty { display: grid; justify-items: center; gap: 14px; text-align: center; padding: 12vh 20px; color: var(--muted); }
    .empty .tile { width: 88px; height: 88px; border-radius: 26px; }
    .empty .tile .ico { width: 44px; height: 44px; }
    .empty strong { font-size: 1.6rem; color: var(--text); }
    .fs-hint { display: none; color: var(--muted); font-size: .9rem; }
    body.is-fullscreen .controls, body.is-fullscreen details.bar, body.kiosk .controls, body.kiosk details.bar { display: none; }
    body.is-fullscreen .fs-hint { display: inline-flex; gap: 8px; align-items: center; }
    body.is-fullscreen .wrap, body.kiosk .wrap { grid-template-rows: auto minmax(0, 1fr); }
    body.kiosk .top { display: none; }
    body.kiosk .wrap { padding: 28px; grid-template-rows: minmax(0, 1fr); }
    body.kiosk .messages { scrollbar-width: none; }
    body.kiosk .messages::-webkit-scrollbar { display: none; }
    @media (max-width: 760px) {
      .wrap { padding: 12px; }
      .feed-form { grid-template-columns: 1fr; }
      .controls .btn-row { width: 100%; }
      .controls .btn-row > * { flex: 1 1 auto; }
      .group-names { max-width: 80vw; }
    }
  </style>
</head>
<body>
${resetDialogHtml()}
  <div class="wrap">
    <header class="bar top">
      <div class="brand">
        <span class="tile">${icon("message")}</span>
        <div class="brand-copy">
          <div class="title">Whatapp Command Center</div>
          <div id="groups-names" class="group-names">Watched groups: none</div>
        </div>
      </div>
      <div class="chips">
        <span class="fs-hint"><kbd>S</kbd> stop flash · <kbd>Esc</kbd> exit fullscreen</span>
        <span id="wa-badge" class="chip bad"><span class="dot"></span><span id="wa-badge-text">Disconnected</span></span>
        <span class="chip">${icon("users")}<span id="groups-badge">0 groups</span></span>
        <span class="chip">${icon("filter")}<span id="filter-note">All messages</span></span>
        <span id="pulse-chip" class="chip">${icon("zap")}<span id="pulse-note">Pulse off</span></span>
      </div>
    </header>

    <nav class="bar controls" aria-label="Display controls">
      <div class="btn-row">
        <a class="btn primary" href="/onboarding">${icon("phone")} Connect WhatsApp</a>
        <a class="btn" href="/settings">${icon("settings")} Settings</a>
        <button id="second-screen" class="hidden" type="button">${icon("monitor")} <span id="second-screen-label">Second screen</span></button>
        <button id="hide-window" class="hidden" type="button" title="Hide the app. Bring it back from the menu bar (Mac) or the system tray (Windows).">${icon("minimize")} Hide to tray</button>
      </div>
      <div class="btn-row">
        <span id="link-status" role="status"></span>
        <button id="open-browser" type="button">${icon("external")} Open Browser</button>
        <button id="copy-link" type="button">${icon("copy")} Copy Link</button>
        <button id="fullscreen" type="button">${icon("maximize")} Fullscreen</button>
        <button id="stop-flash" class="danger" type="button">${icon("bellOff")} Stop Flash <kbd>S</kbd></button>
      </div>
    </nav>

    <details class="bar"><summary>${icon("link")} Display links &amp; subscriptions ${icon("chevron", "ico chev")}</summary>
      <div class="feed-form">
        <label>Group <select id="feed-group"><option value="">All watched groups</option></select></label>
        <label>Tag <input id="feed-tag" placeholder="#foh" aria-label="Display hashtag"></label>
        <button id="feed-open" class="primary" type="button">${icon("external")} Open this display</button>
        <output id="feed-link"></output>
      </div>
    </details>
    <main id="messages" class="messages" aria-live="polite"></main>
  </div>

  <div id="img-modal" class="img-modal-overlay" aria-hidden="true">
    <img id="img-modal-img" class="img-modal-content" src="" alt="Full size">
    <button type="button" id="img-modal-close" class="img-modal-close" aria-label="Close">${icon("close")}</button>
  </div>

  <script>
    const messagesEl = document.getElementById('messages');
    const waBadge = document.getElementById('wa-badge');
    const groupsBadge = document.getElementById('groups-badge');
    const groupsNames = document.getElementById('groups-names');
    const filterNote = document.getElementById('filter-note');
    const pulseNote = document.getElementById('pulse-note');
    const openBrowserBtn = document.getElementById('open-browser');
    const copyLinkBtn = document.getElementById('copy-link');
    const linkStatus = document.getElementById('link-status');
    const stopFlashBtn = document.getElementById('stop-flash');
    const fullscreenBtn = document.getElementById('fullscreen');
    const waBadgeText = document.getElementById('wa-badge-text');
    const pulseChip = document.getElementById('pulse-chip');
    const secondScreenBtn = document.getElementById('second-screen');
    const secondScreenLabel = document.getElementById('second-screen-label');
    const hideWindowBtn = document.getElementById('hide-window');
    const ICONS = ${JSON.stringify({ user: icon("user"), clock: icon("clock"), file: icon("file"), download: icon("download"), message: icon("message") })};
    const GROUP_COLORS = ['#25d366', '#5cb8ff', '#f6c453', '#b197fc', '#ff8a5c', '#4fd1c5', '#f783ac'];
    const kiosk = new URLSearchParams(location.search).get('kiosk') === '1';
    if (kiosk) document.body.classList.add('kiosk');
    let freshId = '';

    let state = { messages: [], connected: false, watchedGroups: [], keywordMode: 'all', keywords: [], pulseEnabled: false, pulseMode: 'all', pulseKeywords: [], flashMode: 'all', messageFontSize: 42, showImages: true, groupKeywords: {} };

    function render() {
      waBadgeText.textContent = state.connected ? 'Connected' : 'Disconnected';
      waBadge.className = 'chip ' + (state.connected ? 'ok' : 'bad');
      const groupCount = (state.watchedGroups || []).length;
      groupsBadge.textContent = groupCount + (groupCount === 1 ? ' group' : ' groups');
      const names = (state.watchedGroups || []).map((group) => group.name || group.id).filter(Boolean);
      groupsNames.textContent = names.length ? 'Watching ' + names.join(', ') : 'No groups watched yet';
      secondScreenBtn.classList.toggle('hidden', !state.desktopApp || kiosk);
      hideWindowBtn.classList.toggle('hidden', !state.desktopApp || kiosk);
      secondScreenLabel.textContent = state.secondScreenOpen ? 'Close second screen' : 'Second screen';
      secondScreenBtn.classList.toggle('primary', Boolean(state.secondScreenOpen));
      if (state.desktopApp) document.body.classList.toggle('is-fullscreen', Boolean(state.mainFullscreen));
      document.documentElement.style.setProperty('--msg-size', String(state.messageFontSize || 42) + 'px');

      const keywords = state.keywords || [];
      if (state.keywordMode === 'keywords' && !state.subscription?.group && !state.subscription?.tag) {
        filterNote.textContent = 'Keywords: ' + (keywords.join(', ') || 'none set');
      } else {
        filterNote.textContent = state.subscription?.tag ? '#' + state.subscription.tag : 'All messages';
      }

      if (state.pulseEnabled) {
        if (state.pulseMode === 'keywords') {
          const pulseKeywords = state.pulseKeywords || [];
          pulseNote.textContent = 'Pulse on: ' + (pulseKeywords.join(', ') || 'no keywords');
        } else {
          pulseNote.textContent = 'Pulse on: all';
        }
        pulseChip.className = 'chip warn';
      } else {
        pulseNote.textContent = 'Pulse off';
        pulseChip.className = 'chip';
        document.body.classList.remove('flashing');
      }

      const rows = (state.messages || []).slice().reverse();
      if (!rows.length) {
        messagesEl.innerHTML = '<div class="empty"><span class="tile">' + ICONS.message + '</span><strong>Waiting for messages</strong><span>New messages from your watched groups will appear here.</span></div>';
        return;
      }

      messagesEl.innerHTML = rows.map((msg) => {
        const ts = formatTime(msg.ts);
        const hasImage = state.showImages && msg.imageUrl;
        const text = msg.text || '';
        const isImageOnly = hasImage && (text === '' || text === '[Image]');
        let textHtml = '';
        if (!isImageOnly && text) {
          textHtml = '<div class="text">' + escapeHtml(text) + '</div>';
        }
        let mediaHtml = '';
        if (hasImage) {
          const fullUrl = msg.imageUrl.startsWith('http') ? msg.imageUrl : (location.origin + msg.imageUrl);
          mediaHtml = '<div class="msg-media"><div class="msg-thumb">'
            + '<img class="msg-thumb-img" src="' + escapeAttr(msg.imageUrl) + '" alt="Attachment" data-full="' + escapeAttr(fullUrl) + '">'
            + '<a class="download-btn" href="' + escapeAttr(fullUrl) + '" download title="Download image" aria-label="Download image" onclick="event.stopPropagation()">' + ICONS.download + '</a>'
            + '</div></div>';
        } else if (msg.attachment && msg.attachment.url) {
          const fileUrl = msg.attachment.url.startsWith('http') ? msg.attachment.url : (location.origin + msg.attachment.url);
          const fileName = msg.attachment.fileName || 'attachment';
          const meta = [msg.attachment.mimeType || 'file', formatBytes(msg.attachment.size)].filter(Boolean).join(' · ');
          mediaHtml = '<div class="msg-media">'
            + '<a class="attachment-card" href="' + escapeAttr(fileUrl) + '" target="_blank" rel="noopener" download>'
            + '<span class="tile info">' + ICONS.file + '</span>'
            + '<span class="attachment-info"><span class="attachment-name">' + escapeHtml(fileName) + '</span>'
            + '<span class="attachment-meta">' + escapeHtml(meta) + '</span></span>'
            + ICONS.download
            + '</a></div>';
        }
        const groupLabel = msg.groupName || msg.chatId;
        const fresh = freshId && msg.id === freshId ? ' fresh' : '';
        return '<article class="msg' + fresh + '" style="--group:' + groupColor(groupLabel) + '">'
          + '<div class="meta"><span class="group-tag">' + escapeHtml(groupLabel) + '</span>'
          + '<span class="meta-item sender">' + ICONS.user + escapeHtml(msg.sender || 'Unknown') + '</span>'
          + '<span class="meta-item">' + ICONS.clock + escapeHtml(ts) + '</span></div>'
          + textHtml
          + mediaHtml
          + '</article>';
      }).join('');
    }

    function escapeHtml(value) {
      const div = document.createElement('div');
      div.textContent = String(value || '');
      return div.innerHTML;
    }
    function escapeAttr(value) {
      const div = document.createElement('div');
      div.textContent = String(value || '');
      return div.innerHTML.replace(/"/g, '&quot;');
    }

    function groupColor(name) {
      let hash = 0;
      for (const ch of String(name || '')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
      return GROUP_COLORS[hash % GROUP_COLORS.length];
    }

    function formatTime(value) {
      const date = new Date(value);
      const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      if (date.toDateString() === new Date().toDateString()) return time;
      return date.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + time;
    }

    function stopFlash() {
      document.body.classList.remove('flashing');
    }

    function formatBytes(value) {
      const size = Number(value || 0);
      if (!size) return '';
      if (size < 1024) return size + ' B';
      if (size < 1024 * 1024) return Math.round(size / 1024) + ' KB';
      return (size / (1024 * 1024)).toFixed(1) + ' MB';
    }

    async function copyDisplayLink() {
      const url = location.pathname.startsWith('/web') ? location.href : location.origin + '/?display=1';
      try {
        await navigator.clipboard.writeText(url);
        linkStatus.textContent = 'Link copied!';
        setTimeout(() => { linkStatus.textContent = ''; }, 2500);
      } catch {
        linkStatus.textContent = url;
      }
    }

    stopFlashBtn.onclick = stopFlash;

    openBrowserBtn.onclick = async () => {
      const invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
      if (invoke) {
        try {
          await invoke('open_in_browser');
          return;
        } catch {
          // Fall through to browser behavior.
        }
      }
      try {
        const res = await fetch('/api/desktop/open-browser', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        if (res.ok) return;
      } catch {
        // Fall through to browser behavior.
      }
      window.open(location.origin + '/?display=1', '_blank', 'noopener');
    };

    copyLinkBtn.onclick = copyDisplayLink;

    document.addEventListener('keydown', (event) => {
      if (event.key.toLowerCase() === 's') stopFlash();
    });

    document.addEventListener('fullscreenchange', () => {
      document.body.classList.toggle('is-fullscreen', Boolean(document.fullscreenElement));
    });

    secondScreenBtn.onclick = async () => {
      const res = await fetch('/api/desktop/second-screen', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ open: !state.secondScreenOpen }) });
      const body = await res.json().catch(() => ({}));
      linkStatus.textContent = res.ok ? '' : (body.error || 'Could not open the second screen.');
    };

    hideWindowBtn.onclick = async () => {
      const res = await fetch('/api/desktop/hide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!res.ok) linkStatus.textContent = 'Could not hide the app.';
    };

    async function setDesktopFullscreen(open) {
      const res = await fetch('/api/desktop/fullscreen', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ open }) });
      if (!res.ok) linkStatus.textContent = 'Could not change fullscreen.';
    }

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.desktopApp && state.mainFullscreen && !imgModal.classList.contains('open')) setDesktopFullscreen(false);
    });

    fullscreenBtn.onclick = async () => {
      if (state.desktopApp) {
        await setDesktopFullscreen(!state.mainFullscreen);
        return;
      }
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    };

    const imgModal = document.getElementById('img-modal');
    const imgModalImg = document.getElementById('img-modal-img');
    const imgModalClose = document.getElementById('img-modal-close');

    function openImageModal(src) {
      imgModalImg.src = src;
      imgModal.classList.add('open');
      imgModal.setAttribute('aria-hidden', 'false');
      document.body.style.overflow = 'hidden';
    }
    function closeImageModal() {
      imgModal.classList.remove('open');
      imgModal.setAttribute('aria-hidden', 'true');
      imgModalImg.src = '';
      document.body.style.overflow = '';
    }

    imgModalClose.onclick = (e) => { e.stopPropagation(); closeImageModal(); };
    imgModal.onclick = (e) => { if (e.target === imgModal) closeImageModal(); };
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && imgModal.classList.contains('open')) closeImageModal();
    });

    messagesEl.addEventListener('click', (e) => {
      const thumb = e.target.closest('.msg-thumb-img');
      if (thumb && thumb.dataset.full) openImageModal(thumb.dataset.full);
    });

    function onSocketMessage(event) {
      const parsed = JSON.parse(event.data);
      if (parsed.type === 'state') {
        state = parsed.payload;
        render();
        return;
      }

      if (parsed.type === 'new-message') {
        const payload = parsed.payload || {};
        const message = payload.message || payload;
        state.messages = (state.messages || []).concat(message).slice(-500);
        freshId = message.id || '';
        if (payload.flash) {
          document.body.classList.add('flashing');
        }
        render();
      }
    }

    function feedQuery() {
      const query = new URLSearchParams(location.search);
      if (location.pathname.startsWith('/web/')) query.set('group', decodeURIComponent(location.pathname.slice(5)));
      return query.toString();
    }
    async function init() {
      const first = await fetch('/api/state?' + feedQuery()).then((r) => r.json());
      state = first;
      render();

      const wsProtocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(wsProtocol + '//' + location.host + '/ws?' + feedQuery());
      ws.onmessage = onSocketMessage;
      ws.onclose = () => setTimeout(init, 2000);
    }

    fetch('/api/display-links').then(r => r.json()).then(data => {
      const select = document.getElementById('feed-group');
      document.getElementById('feed-link').textContent = 'Open on other computers: ' + ((data.networkUrls || []).map(url => url + location.pathname + location.search).join(' · ') || 'not available');
      for (const group of data.groups) { const option = document.createElement('option'); option.value = group.path; option.textContent = group.name; select.append(option); }
    });
    document.getElementById('feed-open').onclick = () => {
      const target = new URL(document.getElementById('feed-group').value || '/web', location.origin);
      const tag = document.getElementById('feed-tag').value.trim().replace(/^#/, '');
      if (tag) target.searchParams.set('tag', tag);
      location.href = target.href;
    };
    init();
  </script>
</body>
</html>`
}

function renderOnboardingHtml(state = {}) {
  const initialHasGroupPin = Boolean(state?.hasGroupPin)
  const pinGateClass = "pin-gate"
  const protectedFlowClass = "hidden"
  const groupsSectionClass = "panel hidden"
  const initialMessage = initialHasGroupPin
    ? "Group PIN required before connecting WhatsApp or changing groups."
    : ""
  const qrSrc = ""

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Setup - Whatapp Command Center</title>
  <style>
    ${baseStyles()}
    body {
      min-height: 100vh;
      background: radial-gradient(1000px 600px at 0% 0%, rgba(37,211,102,0.12), transparent 60%), radial-gradient(800px 500px at 100% 100%, rgba(92,184,255,0.08), transparent 60%), var(--bg);
    }
    .page { width: min(1180px, 100%); margin: 0 auto; padding: 28px 20px 40px; display: grid; gap: 20px; }
    .page-head { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
    .page-head h1 { font-size: 1.8rem; }
    .page-head .muted { font-size: 1rem; }
    .page-head .head-copy { display: grid; gap: 4px; margin-right: auto; }
    .steps { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; list-style: none; padding: 0; margin: 0; }
    .step { display: flex; align-items: center; gap: 12px; padding: 14px 16px; border-radius: var(--radius-sm); border: 1px solid var(--line); background: rgba(19,25,22,0.8); color: var(--muted); font-weight: 700; }
    .step-num { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 50%; background: var(--surface-2); border: 1px solid var(--line-strong); flex: 0 0 auto; }
    .step.active { border-color: var(--accent); color: var(--text); background: var(--accent-soft); }
    .step.active .step-num { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
    .step.done { color: var(--text); }
    .step.done .step-num { background: var(--accent-soft); color: var(--accent); border-color: rgba(37,211,102,0.5); }
    .shell { display: grid; grid-template-columns: minmax(320px, 460px) minmax(320px, 1fr); gap: 20px; align-items: start; }
    .shell:has(#protected-flow.hidden) { grid-template-columns: minmax(280px, 560px); justify-content: center; }
    .panel { background: rgba(19,25,22,0.92); border: 1px solid var(--line); border-radius: var(--radius); padding: 22px; min-width: 0; }
    .qr-panel { display: grid; align-content: start; gap: 18px; }
    .panel-head { display: flex; align-items: center; gap: 14px; }
    .panel-head h2 { font-size: 1.25rem; }
    .panel-head .muted { font-size: .92rem; }
    .status { display: inline-flex; align-items: center; gap: 8px; width: fit-content; }
    .status::before { content: ""; width: 10px; height: 10px; border-radius: 50%; background: var(--warn); }
    .status.ready { background: var(--accent-soft); border-color: rgba(37,211,102,0.4); color: #86f2b2; }
    .status.ready::before { background: var(--accent); }
    .qr-wrap { display: grid; place-items: center; min-height: 320px; background: #fff; border-radius: var(--radius); padding: 18px; box-shadow: 0 0 0 6px var(--accent-soft); }
    .qr-wrap img { width: min(300px, 76vw); height: auto; image-rendering: pixelated; }
    .qr-wrap img:not([src]), .qr-wrap img[src=""] { display: none; }
    .qr-wrap:has(img:not([src])), .qr-wrap:has(img[src=""]) { background: var(--surface-3); box-shadow: none; border: 2px dashed var(--line-strong); }
    .qr-placeholder { display: none; justify-items: center; gap: 10px; color: var(--muted); text-align: center; }
    .qr-wrap:has(img:not([src])) .qr-placeholder, .qr-wrap:has(img[src=""]) .qr-placeholder { display: grid; }
    .how { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; counter-reset: how; }
    .how li { display: flex; gap: 12px; align-items: baseline; counter-increment: how; }
    .how li::before { content: counter(how); display: inline-grid; place-items: center; width: 28px; height: 28px; border-radius: 50%; background: var(--surface-2); border: 1px solid var(--line-strong); font-size: .85rem; font-weight: 800; flex: 0 0 auto; }
    .how b { color: var(--text); }
    .actions, .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .pin-gate { display: grid; gap: 14px; }
    .pin-gate .lead { font-size: 1.05rem; }
    #group-pin { font-size: 1.6rem; letter-spacing: .5em; text-align: center; min-height: 64px; font-weight: 800; }
    #group-pin::placeholder { letter-spacing: normal; font-size: 1rem; font-weight: 600; }
    .pin-gate .actions button { flex: 1 1 160px; }
    .search-wrap { position: relative; }
    .search-wrap .ico { position: absolute; left: 16px; top: 50%; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
    .search-wrap input { padding-left: 50px; }
    .groups { display: grid; gap: 8px; max-height: calc(100vh - 380px); min-height: 200px; overflow: auto; padding-right: 4px; margin-top: 12px; }
    .group-row { display: flex; gap: 14px; align-items: center; min-height: 60px; background: var(--surface-3); border: 1px solid var(--line); border-radius: var(--radius-sm); padding: 10px 16px; cursor: pointer; font-weight: 600; transition: border-color 140ms ease, background 140ms ease; }
    .group-row:hover { border-color: var(--line-strong); }
    .group-row:has(input:checked) { border-color: rgba(37,211,102,0.6); background: var(--accent-soft); }
    .group-row span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .avatar { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 50%; background: var(--surface-2); color: var(--muted); font-weight: 800; flex: 0 0 auto; }
    .group-row:has(input:checked) .avatar { background: var(--accent); color: var(--accent-ink); }
    .groups-foot { display: flex; justify-content: flex-end; margin-top: 16px; }
    .groups-foot button { min-width: 240px; }
    .empty { color: var(--muted); border: 2px dashed var(--line); border-radius: var(--radius-sm); padding: 28px; text-align: center; }
    #message { min-height: 1.4em; color: var(--warn); font-weight: 600; }
    #message:empty { display: none; }
    #message:not(:empty) { display: flex; gap: 10px; align-items: center; padding: 12px 16px; border-radius: var(--radius-sm); background: var(--warn-soft); border: 1px solid rgba(246,196,83,0.35); }
    @media (max-width: 860px) {
      .shell { grid-template-columns: 1fr; }
      .groups { max-height: none; }
      .steps { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
${resetDialogHtml()}
  <div class="page">
    <header class="page-head">
      <span class="tile">${icon("message")}</span>
      <div class="head-copy">
        <h1>Connect WhatsApp / Groups</h1>
        <div class="muted">Three quick steps and your big screen is live.</div>
      </div>
      <a class="btn ghost" href="/?display=1">${icon("back")} Back to display</a>
    </header>
    <ol class="steps" aria-label="Setup progress">
      <li id="step-pin" class="step active"><span class="step-num">1</span> Create or enter PIN</li>
      <li id="step-link" class="step"><span class="step-num">2</span> Link your phone</li>
      <li id="step-groups" class="step"><span class="step-num">3</span> Choose groups</li>
    </ol>
  <main class="shell">
    <section class="panel qr-panel">
      <div class="panel-head">
        <span class="tile info">${icon("qr")}</span>
        <div>
          <h2>Link WhatsApp</h2>
          <div class="muted">Create your PIN, link WhatsApp, then choose groups.</div>
        </div>
      </div>
      <div id="phase" class="status chip">Starting</div>
      <div id="pin-gate" class="${pinGateClass}">
        <strong id="pin-title" class="lead">Group PIN required</strong>
        <div class="muted">Enter your PIN to manage groups. On first use, enter 4–8 digits to create your PIN. If you forgot it, logout of WhatsApp and reset the PIN.</div>
        <input id="group-pin" type="password" inputmode="numeric" pattern="[0-9]*" placeholder="Enter PIN" aria-label="Group PIN" minlength="4" maxlength="8" autocomplete="off">
        <div class="actions">
          <button id="unlock-pin" class="primary" type="button">${icon("unlock")} <span id="unlock-label">Unlock</span></button>
          <button id="forgot-pin" class="danger" type="button">${icon("reset")} Forgot PIN</button>
        </div>
      </div>
      <div id="protected-flow" class="${protectedFlowClass}">
        <div class="qr-wrap">
          <img id="qr" alt="WhatsApp QR code"${qrSrc}>
          <div class="qr-placeholder">${icon("qr", "ico")}<span>Waiting for a QR code…<br>It appears here in a few seconds.</span></div>
        </div>
        <ol class="how" style="margin-top:18px">
          <li><span>Open <b>WhatsApp</b> on your phone</span></li>
          <li><span>Go to <b>Settings → Linked devices</b></span></li>
          <li><span>Tap <b>Link a device</b> and scan this code</span></li>
        </ol>
        <div class="actions" style="margin-top:18px">
          <a class="btn" href="/?display=1">${icon("monitor")} Open display</a>
          <button id="copy-link" type="button">${icon("copy")} Copy Link</button>
          <button id="rescan" class="danger" type="button">${icon("logout")} Logout and rescan</button>
        </div>
      </div>
      <div id="message" role="status">${escapeHtml(initialMessage)}</div>
    </section>

    <section id="groups-section" class="${groupsSectionClass}">
      <div class="row" style="justify-content:space-between; margin-bottom: 16px;">
        <div class="panel-head">
          <span class="tile violet">${icon("users")}</span>
          <div>
            <h2>Groups</h2>
            <div id="group-count" class="muted">No groups loaded</div>
          </div>
        </div>
        <button id="refresh" type="button">${icon("refresh")} Refresh groups</button>
      </div>
      <div class="search-wrap">${icon("search")}<input id="search" type="search" placeholder="Search groups by name"></div>
      <div id="groups" class="groups"></div>
      <div class="groups-foot">
        <button id="save" class="primary" type="button">${icon("check")} Save selected groups</button>
      </div>
    </section>
  </main>
  </div>

  <script>
    const phaseEl = document.getElementById('phase');
    const qrEl = document.getElementById('qr');
    const messageEl = document.getElementById('message');
    const pinGate = document.getElementById('pin-gate');
    const protectedFlow = document.getElementById('protected-flow');
    const groupsSection = document.getElementById('groups-section');
    const groupPinInput = document.getElementById('group-pin');
    const unlockPinBtn = document.getElementById('unlock-pin');
    const forgotPinBtn = document.getElementById('forgot-pin');
    const groupsEl = document.getElementById('groups');
    const groupCountEl = document.getElementById('group-count');
    const searchEl = document.getElementById('search');
    const refreshBtn = document.getElementById('refresh');
    const saveBtn = document.getElementById('save');
    const rescanBtn = document.getElementById('rescan');
    const copyLinkBtn = document.getElementById('copy-link');

    let knownGroups = [];
    let knownGroupSignature = '';
    let selectedIds = new Set();
    let qrWasAvailable = false;
    let hasGroupPin = ${initialHasGroupPin ? "true" : "false"};
    let groupPinAuth = '';

    function setMessage(value) {
      messageEl.textContent = value || '';
    }

    let currentPhase = 'starting';
    function setPhase(value) {
      currentPhase = String(value || 'starting');
      const label = currentPhase.replaceAll('_', ' ');
      phaseEl.textContent = label.charAt(0).toUpperCase() + label.slice(1);
      phaseEl.classList.toggle('ready', value === 'ready' || value === 'connected');
      updateSteps();
    }

    function updateSteps() {
      const linked = currentPhase === 'ready' || currentPhase === 'connected';
      const stage = !groupPinAuth ? 0 : (linked ? 2 : 1);
      ['step-pin', 'step-link', 'step-groups'].forEach((id, index) => {
        const el = document.getElementById(id);
        el.classList.toggle('active', index === stage);
        el.classList.toggle('done', index < stage);
        el.querySelector('.step-num').textContent = index < stage ? '✓' : String(index + 1);
      });
    }

    function updateLockUi() {
      const locked = !groupPinAuth;
      document.getElementById('pin-title').textContent = hasGroupPin ? 'Group PIN required' : 'Create your group PIN';
      document.getElementById('unlock-label').textContent = hasGroupPin ? 'Unlock' : 'Create PIN';
      pinGate.classList.toggle('hidden', !locked);
      protectedFlow.classList.toggle('hidden', locked);
      groupsSection.classList.toggle('hidden', locked);
      if (locked) setMessage(hasGroupPin ? 'Group PIN required before connecting WhatsApp or changing groups.' : 'Choose a 4–8 digit PIN to protect group management.');
      updateSteps();
    }

    function renderGroups() {
      const term = searchEl.value.trim().toLowerCase();
      const filtered = knownGroups.filter((group) =>
        String(group.name || group.id).toLowerCase().includes(term)
      );
      groupCountEl.textContent = knownGroups.length
        ? String(selectedIds.size) + ' selected from ' + String(knownGroups.length)
        : 'No groups loaded';
      if (!filtered.length) {
        groupsEl.innerHTML = '<div class="empty">No groups found. Scan the QR, then refresh groups.</div>';
        return;
      }
      groupsEl.innerHTML = filtered.map((group) => {
        const checked = selectedIds.has(group.id) ? 'checked' : '';
        const name = group.name || group.id;
        return '<label class="group-row">'
          + '<input type="checkbox" data-id="' + escapeAttr(group.id) + '" ' + checked + '>'
          + '<span class="avatar" aria-hidden="true">' + escapeHtml(name.trim().charAt(0).toUpperCase() || '#') + '</span>'
          + '<span>' + escapeHtml(name) + '</span>'
          + '</label>';
      }).join('');
    }

    async function loadQr() {
      const res = await fetch('/api/setup/qr.png?ts=' + Date.now(), { headers: { 'x-group-pin': groupPinAuth } });
      if (!res.ok) return;
      if (qrEl.src.startsWith('blob:')) URL.revokeObjectURL(qrEl.src);
      qrEl.src = URL.createObjectURL(await res.blob());
    }
    async function loadStatus() {
      const status = await fetch('/api/desktop/status', { headers: { 'x-group-pin': groupPinAuth } }).then((r) => r.json());
      setPhase(status.setupPhase);
      const state = status.state || {};
      hasGroupPin = Boolean(state.hasGroupPin);
      updateLockUi();
      if (!groupPinAuth) return;
      if (status.qrAvailable) {
        loadQr();
      }
      qrWasAvailable = Boolean(status.qrAvailable);

      const nextKnownGroups = mergeGroups(state.knownGroups || [], state.watchedGroups || []);
      const nextSignature = JSON.stringify(nextKnownGroups);
      if (nextSignature !== knownGroupSignature) {
        knownGroups = nextKnownGroups;
        knownGroupSignature = nextSignature;
        (state.watchedGroups || []).forEach((group) => selectedIds.add(group.id));
        renderGroups();
      }
    }

    async function refreshGroups() {
      setMessage('Refreshing groups...');
      const res = await fetch('/api/groups/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin: groupPinAuth }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(body.error || 'Could not refresh groups.');
        return;
      }
      knownGroups = mergeGroups(body.knownGroups || [], body.watchedGroups || []);
      knownGroupSignature = JSON.stringify(knownGroups);
      setMessage('Groups refreshed.');
      renderGroups();
    }

    async function saveGroups() {
      const watchedGroups = knownGroups.filter((group) => selectedIds.has(group.id));
      const res = await fetch('/api/onboarding/groups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ watchedGroups, groupPinAuth }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(body.error || 'Could not save groups.');
        return;
      }
      setMessage('Groups saved. Opening display...');
      setTimeout(() => { location.href = '/'; }, 400);
    }

    async function unlockPin() {
      const pin = groupPinInput.value.trim();
      if (!hasGroupPin) {
        const created = await fetch('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupPinNew: pin }) });
        if (!created.ok) { setMessage((await created.json()).error); return; }
        hasGroupPin = true;
      }
      const res = await fetch('/api/groups/unlock', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(body.error || 'PIN is incorrect.');
        return;
      }
      groupPinAuth = pin;
      knownGroups = mergeGroups(body.knownGroups || [], body.watchedGroups || []);
      knownGroupSignature = JSON.stringify(knownGroups);
      selectedIds = new Set((body.watchedGroups || []).map((group) => group.id));
      updateLockUi();
      renderGroups();
      setMessage('Unlocked.');
    }

    async function forgotPin() {
      if (!await confirmReset()) return;
      setMessage('Logging out of WhatsApp and resetting PIN...');
      const res = await fetch('/api/groups/forgot-pin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(body.error || 'Could not reset PIN.');
        return;
      }
      hasGroupPin = false;
      groupPinAuth = '';
      groupPinInput.value = '';
      selectedIds = new Set();
      updateLockUi();
      setPhase(body.setupPhase || 'waiting_for_qr');
      qrWasAvailable = false;
      loadQr();
      knownGroups = []; renderGroups();
      setMessage('PIN reset. Create a new PIN above, then scan WhatsApp again.');
    }

    async function rescan() {
      setMessage('Starting a fresh QR...');
      const res = await fetch('/api/desktop/rescan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupPinAuth }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(body.error || 'Could not start rescan.');
        return;
      }
      setPhase(body.setupPhase || 'waiting_for_qr');
      qrWasAvailable = false;
      loadQr();
    }

    groupsEl.addEventListener('change', (event) => {
      const target = event.target;
      if (!target || target.type !== 'checkbox') return;
      const id = target.getAttribute('data-id');
      if (!id) return;
      if (target.checked) selectedIds.add(id);
      else selectedIds.delete(id);
      renderGroups();
    });

    searchEl.addEventListener('input', renderGroups);
    unlockPinBtn.onclick = unlockPin;
    groupPinInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') unlockPin(); });
    forgotPinBtn.onclick = forgotPin;
    refreshBtn.onclick = refreshGroups;
    saveBtn.onclick = saveGroups;
    rescanBtn.onclick = rescan;
    copyLinkBtn.onclick = async () => {
      const url = location.origin + '/?display=1';
      try {
        await navigator.clipboard.writeText(url);
        setMessage('Link copied.');
      } catch {
        setMessage(url);
      }
    };

    function mergeGroups(a, b) {
      const byId = new Map();
      [a, b].forEach((list) => {
        (Array.isArray(list) ? list : []).forEach((group) => {
          const id = String(group && group.id || '').trim();
          if (!id) return;
          const name = String(group && group.name || '').trim();
          if (!byId.has(id)) byId.set(id, { id, name: name || id });
          else if (name && byId.get(id).name === id) byId.set(id, { id, name });
        });
      });
      return Array.from(byId.values()).sort((x, y) => x.name.localeCompare(y.name));
    }

    function escapeHtml(value) {
      const div = document.createElement('div');
      div.textContent = String(value || '');
      return div.innerHTML;
    }

    function escapeAttr(value) {
      return escapeHtml(value).replace(/"/g, '&quot;');
    }

    loadStatus().catch((error) => setMessage(error.message || String(error)));
    setInterval(() => {
      loadStatus().catch((error) => setMessage(error.message || String(error)));
    }, 1500);
  </script>
</body>
</html>`
}

function renderSettingsHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Settings - Whatapp Command Center</title>
  <style>
    ${baseStyles()}
    body {
      background: radial-gradient(900px 500px at 10% -10%, rgba(37,211,102,0.09), transparent 60%), var(--bg);
      min-height: 100vh;
      padding: 20px;
    }
    .settings-shell { width: min(1080px, 100%); margin: 0 auto; display: grid; gap: 16px; }
    .settings-header, .settings-footer {
      position: sticky;
      z-index: 3;
      background: rgba(10,14,12,0.88);
      border: 1px solid var(--line);
      backdrop-filter: blur(14px);
      border-radius: var(--radius);
      padding: 14px 16px;
      display: flex;
      gap: 14px;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
    }
    .settings-header { top: 12px; }
    .settings-footer { bottom: 12px; }
    .title-block { display: flex; gap: 14px; align-items: center; min-width: 220px; }
    .title-block h1 { font-size: 1.6rem; }
    .settings-section { background: rgba(19,25,22,0.92); border: 1px solid var(--line); border-radius: var(--radius); padding: 22px; display: grid; gap: 18px; }
    .section-heading { display: flex; gap: 14px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
    .heading-title { display: flex; gap: 14px; align-items: center; }
    .heading-copy { display: grid; gap: 2px; }
    .heading-copy h2 { font-size: 1.25rem; }
    .heading-copy .muted { font-size: .95rem; }
    #pin-note { font-size: .9rem; }
    .field { display: grid; gap: 8px; min-width: 0; align-content: start; }
    .field-label { color: var(--muted); font-size: .9rem; font-weight: 700; }
    .control-grid { display: grid; grid-template-columns: repeat(2, minmax(240px, 1fr)); gap: 14px; }
    .switch {
      display: flex;
      gap: 14px;
      align-items: center;
      min-height: 60px;
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      padding: 10px 16px;
      background: var(--surface-3);
      color: var(--text);
      font-weight: 600;
      cursor: pointer;
    }
    .switch:hover { border-color: var(--line-strong); }
    .switch input[type="checkbox"] {
      appearance: none;
      -webkit-appearance: none;
      width: 50px;
      height: 30px;
      border-radius: 999px;
      background: #34413b;
      position: relative;
      transition: background 160ms ease;
      order: 2;
      margin-left: auto;
    }
    .switch input[type="checkbox"]::after {
      content: "";
      position: absolute;
      top: 3px;
      left: 3px;
      width: 24px;
      height: 24px;
      border-radius: 50%;
      background: #fff;
      box-shadow: 0 1px 3px rgba(0,0,0,0.4);
      transition: transform 160ms ease;
    }
    .switch input[type="checkbox"]:checked { background: var(--accent); }
    .switch input[type="checkbox"]:checked::after { transform: translateX(20px); }
    .switch:has(input:checked) { border-color: rgba(37,211,102,0.45); }
    .switch-copy { display: grid; gap: 2px; }
    .switch-copy small { color: var(--muted); font-weight: 500; font-size: .85rem; }
    .size-row { display: flex; gap: 12px; align-items: center; }
    .size-row input[type="range"] { flex: 1; min-height: 0; padding: 0; border: none; background: transparent; accent-color: var(--accent); box-shadow: none; }
    .size-row input[type="number"] { width: 100px; text-align: center; }
    .size-preview { color: var(--muted); font-weight: 800; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; line-height: 1.2; }
    .group-list { display: grid; gap: 8px; max-height: 340px; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius-sm); padding: 10px; background: var(--surface-3); }
    .group-row { display: grid; grid-template-columns: auto minmax(140px, 1fr) minmax(220px, 1.3fr); align-items: center; gap: 12px; padding: 8px 10px; border-radius: 10px; }
    .group-row:has(input[type="checkbox"]:checked) { background: var(--accent-soft); }
    .group-row span { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .group-row input[type="text"] { min-height: 46px; font-size: .95rem; }
    .search-wrap { position: relative; }
    .search-wrap .ico { position: absolute; left: 16px; top: 50%; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
    .search-wrap input { padding-left: 50px; }
    .webhook-list { display: grid; gap: 14px; }
    .empty-note { display: flex; gap: 12px; align-items: center; border: 2px dashed var(--line-strong); border-radius: var(--radius-sm); color: var(--muted); padding: 20px; background: var(--surface-3); }
    .webhook-card { display: grid; gap: 14px; border: 1px solid var(--line-strong); border-radius: var(--radius); background: var(--surface-3); padding: 18px; }
    .webhook-card-header { display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
    .webhook-summary { display: flex; gap: 12px; align-items: center; min-width: 220px; font-size: 1.05rem; }
    .webhook-summary .tile { width: 40px; height: 40px; border-radius: 12px; }
    .webhook-summary .tile .ico { width: 22px; height: 22px; }
    .method-tag { padding: 3px 10px; border-radius: 8px; background: var(--info-soft); color: var(--info); font-size: .8rem; font-weight: 800; letter-spacing: .04em; }
    .webhook-card .switch { min-height: 52px; background: var(--surface); }
    .webhook-grid { display: grid; grid-template-columns: repeat(2, minmax(200px, 1fr)); gap: 14px; }
    .webhook-wide { grid-column: 1 / -1; }
    .conditional.hidden { display: none !important; }
    .row-inline { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; }
    .subhead { font-size: 1rem; color: var(--muted); font-weight: 700; margin-top: 4px; }
    #status { color: var(--accent); font-weight: 700; min-height: 1.2em; }
    @media (max-width: 760px) {
      body { padding: 10px; }
      .settings-header, .settings-footer { position: static; }
      .control-grid, .webhook-grid { grid-template-columns: 1fr; }
      .webhook-wide { grid-column: auto; }
      .group-row { grid-template-columns: auto 1fr; }
      .group-row input[type="text"] { grid-column: 1 / -1; }
    }
  </style>
</head>
<body>
${resetDialogHtml()}
  <main class="settings-shell">
    <header class="settings-header">
      <div class="title-block">
        <span class="tile">${icon("settings")}</span>
        <div>
          <h1>Settings</h1>
          <div class="muted">Tune the display, group access, and automations.</div>
        </div>
      </div>
      <div class="actions">
        <a class="btn ghost" href="/?display=1">${icon("back")} Display</a>
        <button id="save" class="primary" type="button">${icon("check")} Save changes</button>
      </div>
    </header>

    <section class="settings-section">
      <div class="section-heading">
        <div class="heading-title"><span class="tile info">${icon("monitor")}</span>
          <div class="heading-copy"><h2>Display</h2><div class="muted">Control what appears on the public screen.</div></div>
        </div>
      </div>
      <div class="control-grid">
        <label class="switch"><input id="show-images" type="checkbox" checked><span class="switch-copy">Show images in messages<small>Photos appear as thumbnails you can tap to enlarge.</small></span></label>
        <div class="field">
          <label class="field-label" for="font-size">Message font size</label>
          <div class="size-row">
            <input id="font-size-range" type="range" min="16" max="120" step="1" aria-label="Message font size slider">
            <input id="font-size" type="number" min="16" max="120" step="1">
          </div>
          <div id="size-preview" class="size-preview" aria-hidden="true">Aa — preview</div>
        </div>
      </div>
    </section>

    <section id="desktop-section" class="settings-section hidden">
      <div class="section-heading">
        <div class="heading-title"><span class="tile">${icon("monitor")}</span>
          <div class="heading-copy"><h2>Desktop app</h2><div class="muted">Second screen, system tray and network port.</div></div>
        </div>
      </div>
      <div class="control-grid">
        <label class="switch"><input id="minimize-to-tray" type="checkbox"><span class="switch-copy">Close button hides to tray / menu bar<small>Closing the window keeps the app running. Bring it back from the icon in the menu bar (Mac) or system tray (Windows). Quit from that icon's menu.</small></span></label>
        <label class="switch"><input id="second-screen-enabled" type="checkbox"><span class="switch-copy">Open second screen at launch<small>Shows messages fullscreen and always on top on another monitor when the app starts.</small></span></label>
        <div class="field">
          <label class="field-label" for="second-screen-monitor">Second screen monitor</label>
          <select id="second-screen-monitor"><option value="">Auto — first extra screen</option></select>
        </div>
        <div class="field">
          <span class="field-label">Right now</span>
          <button id="second-screen-toggle" type="button">${icon("monitor")} <span id="second-screen-toggle-label">Open on second screen</span></button>
        </div>
        <div class="field">
          <label class="field-label" for="dashboard-port">Dashboard port</label>
          <input id="dashboard-port" type="number" min="1024" max="65535" step="1" inputmode="numeric">
          <small class="muted">Change this if another program already uses the port. The app restarts on the new port when you save; display links on other devices change with it.</small>
        </div>
      </div>
    </section>

    <section class="settings-section">
      <div class="section-heading">
        <div class="heading-title"><span class="tile warn">${icon("filter")}</span>
          <div class="heading-copy"><h2>Filters and pulse</h2><div class="muted">Limit visible messages and control the flash behavior.</div></div>
        </div>
      </div>
      <div class="control-grid">
        <label class="switch"><input id="keyword-toggle" type="checkbox"><span class="switch-copy">Only show keyword matches<small>Hide messages that don't contain a keyword.</small></span></label>
        <div class="field">
          <label class="field-label" for="keywords">Message keywords</label>
          <input id="keywords" type="text" placeholder="urgent, dispatch, safety">
        </div>
        <label class="switch"><input id="pulse-enabled" type="checkbox"><span class="switch-copy">Pulse on new messages<small>Flash the screen red so nobody misses it.</small></span></label>
        <div class="field">
          <label class="field-label" for="pulse-mode">Pulse behavior</label>
          <select id="pulse-mode">
            <option value="all">Pulse on all shown messages</option>
            <option value="keywords">Pulse on keyword matches only</option>
          </select>
        </div>
        <div id="pulse-keywords-wrap" class="field webhook-wide hidden">
          <label class="field-label" for="pulse-keywords">Pulse keywords</label>
          <input id="pulse-keywords" type="text" placeholder="urgent, escalation, outage">
        </div>
      </div>
    </section>

    <section class="settings-section">
      <div class="section-heading">
        <div class="heading-title"><span class="tile violet">${icon("lock")}</span>
          <div class="heading-copy"><h2>Groups and PIN</h2><div class="muted">Unlock group management before changing watched groups or group keywords.</div></div>
        </div>
        <div id="pin-note" class="chip"></div>
      </div>
      <div class="control-grid">
        <div class="field">
          <label class="field-label" for="groups-pin">Group PIN</label>
          <input id="groups-pin" type="password" inputmode="numeric" pattern="[0-9]*" placeholder="Enter PIN">
        </div>
        <div class="field">
          <span class="field-label">&nbsp;</span>
          <div class="row-inline">
            <button id="unlock-groups" class="primary" type="button">${icon("unlock")} Unlock groups</button>
            <button id="forgot-pin" class="danger" type="button">${icon("reset")} Forgot PIN</button>
          </div>
        </div>
      </div>
      <div id="groups-panel" class="hidden">
        <div class="row-inline" style="justify-content:space-between">
          <div class="search-wrap" style="flex:1;min-width:220px">${icon("search")}<input id="group-search" type="text" placeholder="Search groups by name" aria-label="Search groups"></div>
          <button id="refresh-groups" type="button">${icon("refresh")} Refresh groups</button>
        </div>
        <div id="group-list" class="group-list" style="margin-top:12px;"></div>
      </div>
      <div class="subhead">Change PIN</div>
      <div class="control-grid">
        <div class="field">
          <label class="field-label" for="pin-current">Current PIN</label>
          <input id="pin-current" type="password" inputmode="numeric" pattern="[0-9]*" placeholder="Current PIN if set">
        </div>
        <div class="field">
          <label class="field-label" for="pin-new">New PIN</label>
          <input id="pin-new" type="password" inputmode="numeric" pattern="[0-9]*" placeholder="4-8 digits">
        </div>
      </div>
    </section>

    <section class="settings-section">
      <div class="section-heading">
        <div class="heading-title"><span class="tile">${icon("webhook")}</span>
          <div class="heading-copy"><h2>Webhooks</h2><div class="muted">Call external systems from watched messages. Use {{text}}, {{sender}}, {{groupName}}, {{chatId}}, {{messageId}}, {{match1}}, or named regex groups.</div></div>
        </div>
        <button id="add-webhook" type="button" aria-label="Add webhook">${icon("plus")} Add webhook</button>
      </div>
      <div id="webhook-list" class="webhook-list"></div>
    </section>

    <footer class="settings-footer">
      <div id="status" role="status"></div>
      <div class="actions">
        <a class="btn ghost" href="/?display=1">${icon("back")} Display</a>
        <button id="save-footer" class="primary" type="button">${icon("check")} Save changes</button>
      </div>
    </footer>
  </main>

  <script>
    const showImagesInput = document.getElementById('show-images');
    const keywordToggle = document.getElementById('keyword-toggle');
    const keywordsInput = document.getElementById('keywords');
    const pulseEnabledInput = document.getElementById('pulse-enabled');
    const pulseModeInput = document.getElementById('pulse-mode');
    const pulseKeywordsWrap = document.getElementById('pulse-keywords-wrap');
    const pulseKeywordsInput = document.getElementById('pulse-keywords');
    const fontSizeInput = document.getElementById('font-size');
    const fontSizeRange = document.getElementById('font-size-range');
    const sizePreview = document.getElementById('size-preview');
    const desktopSection = document.getElementById('desktop-section');
    const minimizeToTrayInput = document.getElementById('minimize-to-tray');
    const secondScreenEnabledInput = document.getElementById('second-screen-enabled');
    const secondScreenMonitorInput = document.getElementById('second-screen-monitor');
    const secondScreenToggle = document.getElementById('second-screen-toggle');
    const secondScreenToggleLabel = document.getElementById('second-screen-toggle-label');
    const dashboardPortInput = document.getElementById('dashboard-port');
    const ICONS = ${JSON.stringify({ webhook: icon("webhook"), trash: icon("trash"), info: icon("info") })};
    let secondScreenOpen = false;
    let desktopApp = false;

    function syncFontSize(value) {
      const size = Math.min(120, Math.max(16, Number(value) || 42));
      fontSizeInput.value = size;
      fontSizeRange.value = size;
      sizePreview.style.fontSize = Math.min(size, 64) + 'px';
    }
    fontSizeRange.addEventListener('input', () => syncFontSize(fontSizeRange.value));
    fontSizeInput.addEventListener('input', () => syncFontSize(fontSizeInput.value));

    function renderDesktop(state) {
      desktopApp = Boolean(state.desktopApp);
      desktopSection.classList.toggle('hidden', !state.desktopApp);
      minimizeToTrayInput.checked = Boolean(state.minimizeToTray);
      dashboardPortInput.value = state.dashboardPort || Number(location.port) || 3399;
      secondScreenEnabledInput.checked = Boolean(state.secondScreenEnabled);
      const screens = Array.isArray(state.screens) ? state.screens : [];
      const chosen = state.secondScreenMonitor || '';
      secondScreenMonitorInput.innerHTML = '<option value="">Auto — first extra screen</option>' + screens.map((screen) => {
        const label = (screen.name || 'Screen') + (screen.width ? ' (' + screen.width + '×' + screen.height + ')' : '') + (screen.primary ? ' · main' : '');
        return '<option value="' + escapeHtml(screen.name || '') + '">' + escapeHtml(label) + '</option>';
      }).join('');
      if (chosen && !screens.some((screen) => screen.name === chosen)) {
        secondScreenMonitorInput.insertAdjacentHTML('beforeend', '<option value="' + escapeHtml(chosen) + '">' + escapeHtml(chosen) + ' (not connected)</option>');
      }
      secondScreenMonitorInput.value = chosen;
      secondScreenOpen = Boolean(state.secondScreenOpen);
      secondScreenToggleLabel.textContent = secondScreenOpen ? 'Close second screen' : 'Open on second screen';
    }

    secondScreenToggle.onclick = async () => {
      const res = await fetch('/api/desktop/second-screen', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ open: !secondScreenOpen, monitor: secondScreenMonitorInput.value }),
      });
      const body = await res.json().catch(() => ({}));
      statusEl.textContent = res.ok ? (secondScreenOpen ? 'Closing second screen…' : 'Opening second screen…') : (body.error || 'Could not change the second screen.');
      setTimeout(async () => renderDesktop(await fetch('/api/state').then((r) => r.json())), 900);
    };
    const pinNote = document.getElementById('pin-note');
    const groupsPinInput = document.getElementById('groups-pin');
    const unlockGroupsBtn = document.getElementById('unlock-groups');
    const pinCurrentInput = document.getElementById('pin-current');
    const pinNewInput = document.getElementById('pin-new');
    const groupsPanel = document.getElementById('groups-panel');
    const refreshGroupsBtn = document.getElementById('refresh-groups');
    const forgotPinBtn = document.getElementById('forgot-pin');
    const groupSearchInput = document.getElementById('group-search');
    const groupListEl = document.getElementById('group-list');
    const addWebhookBtn = document.getElementById('add-webhook');
    const webhookListEl = document.getElementById('webhook-list');
    const statusEl = document.getElementById('status');
    const saveBtn = document.getElementById('save');
    const saveFooterBtn = document.getElementById('save-footer');

    let knownGroups = [];
    let watchedIds = new Set();
    let groupKeywords = {};
    let groupsUnlocked = false;
    let hasGroupPin = false;
    let unlockedPin = '';
    let groupSearchTerm = '';
    let webhooks = [];

    function renderGroups() {
      if (!knownGroups.length) {
        groupListEl.innerHTML = '<div class="muted">No groups available yet. Run setup again to refresh group list.</div>';
        return;
      }

      const filtered = knownGroups.filter((group) =>
        String(group.name || group.id).toLowerCase().includes(groupSearchTerm.toLowerCase())
      );
      if (!filtered.length) {
        groupListEl.innerHTML = '<div class="muted">No groups matched your search.</div>';
        return;
      }

      groupListEl.innerHTML = filtered.map((group) => {
        const checked = watchedIds.has(group.id) ? 'checked' : '';
        const kw = (groupKeywords[group.id] || []).join(', ');
        return '<div class="group-row">'
          + '<input type="checkbox" data-group-id="' + escapeHtml(group.id) + '" ' + checked + '>'
          + '<span>' + escapeHtml(group.name || group.id) + '</span>'
          + '<input type="text" data-group-keywords="' + escapeHtml(group.id) + '" placeholder="Keywords for this group (optional)" aria-label="Keywords for ' + escapeHtml(group.name || group.id) + '" value="' + escapeHtml(kw) + '">'
          + '</div>';
      }).join('');
    }

    function escapeHtml(value) {
      const div = document.createElement('div');
      div.textContent = String(value || '');
      return div.innerHTML;
    }

    function renderWebhooks() {
      if (!webhooks.length) {
        webhookListEl.innerHTML = '<div class="empty-note">' + ICONS.info + 'No webhooks configured. Add one to call an API when a watched message arrives.</div>';
        return;
      }

      webhookListEl.innerHTML = webhooks.map((rule, index) => {
        return '<div class="webhook-card" data-webhook-index="' + String(index) + '" data-webhook-id="' + escapeHtml(rule.id || '') + '">'
          + '<div class="webhook-card-header">'
          + '<div class="webhook-summary"><span class="tile">' + ICONS.webhook + '</span><strong data-webhook-summary-name>' + escapeHtml(rule.name || 'Webhook') + '</strong><span class="method-tag" data-webhook-summary-method>' + escapeHtml((rule.method || 'POST').toUpperCase()) + '</span></div>'
          + '<div class="row-inline">'
          + '<label class="switch"><input type="checkbox" data-webhook-enabled ' + (rule.enabled === false ? '' : 'checked') + '> Enabled</label>'
          + '<button class="danger" type="button" data-webhook-remove aria-label="Remove webhook">' + ICONS.trash + ' Remove</button>'
          + '</div>'
          + '</div>'
          + '<div class="webhook-grid">'
          + '<div class="field"><label class="field-label">Name</label><input data-webhook-name type="text" placeholder="Notify CRM" value="' + escapeHtml(rule.name || '') + '"></div>'
          + '<div class="field"><label class="field-label">Trigger</label><select data-webhook-trigger class="webhook-trigger">'
          + '<option value="all" ' + selected(rule.triggerType, 'all') + '>Every message</option>'
          + '<option value="sender" ' + selected(rule.triggerType, 'sender') + '>Every message from sender</option>'
          + '<option value="keyword" ' + selected(rule.triggerType, 'keyword') + '>Every message containing keyword</option>'
          + '</select></div>'
          + '<div class="field conditional" data-field-for="sender"><label class="field-label">Sender</label><input data-webhook-sender type="text" placeholder="Exact sender name" value="' + escapeHtml(rule.sender || '') + '"></div>'
          + '<div class="field conditional" data-field-for="keyword"><label class="field-label">Keyword</label><input data-webhook-keyword type="text" placeholder="urgent" value="' + escapeHtml(rule.keyword || '') + '"></div>'
          + '<label class="switch conditional" data-field-for="keywordRegex"><input type="checkbox" data-webhook-keyword-regex ' + (rule.keywordIsRegex ? 'checked' : '') + '> Keyword is regex</label>'
          + '<div class="field"><label class="field-label">Method</label><select data-webhook-method>'
          + methodOption(rule.method, 'POST') + methodOption(rule.method, 'GET') + methodOption(rule.method, 'PUT') + methodOption(rule.method, 'PATCH') + methodOption(rule.method, 'DELETE')
          + '</select></div>'
          + '<div class="field webhook-wide"><label class="field-label">URL</label><input data-webhook-url type="text" placeholder="https://example.com/hooks/{{groupName}}" value="' + escapeHtml(rule.url || '') + '"></div>'
          + '<label class="switch webhook-wide"><input type="checkbox" data-webhook-entire ' + (rule.sendEntireMessage ? 'checked' : '') + '> Send entire message as JSON body</label>'
          + '<div class="field webhook-wide conditional" data-field-for="body"><label class="field-label">Body template</label><textarea data-webhook-body placeholder="{&quot;text&quot;:&quot;{{text}}&quot;,&quot;sender&quot;:&quot;{{sender}}&quot;}">' + escapeHtml(rule.bodyTemplate || '') + '</textarea></div>'
          + '<div class="field webhook-wide"><label class="field-label">Regex extraction</label><input data-webhook-regex type="text" placeholder="order\\\\s+(?<orderId>\\\\d+)" value="' + escapeHtml(rule.regex || '') + '"></div>'
          + '<div class="field webhook-wide"><label class="field-label">Headers</label><textarea data-webhook-headers placeholder="Authorization: Bearer {{match1}}">' + escapeHtml(headersToText(rule.headers || {})) + '</textarea></div>'
          + '</div>'
          + '</div>';
      }).join('');
      document.querySelectorAll('.webhook-card').forEach(toggleWebhookFields);
    }

    function selected(value, expected) {
      return (value || 'all') === expected ? 'selected' : '';
    }

    function methodOption(value, expected) {
      return '<option value="' + expected + '" ' + (String(value || 'POST').toUpperCase() === expected ? 'selected' : '') + '>' + expected + '</option>';
    }

    function headersToText(headers) {
      return Object.entries(headers || {}).map(([key, value]) => key + ': ' + value).join('\\n');
    }

    function parseHeaders(value) {
      const out = {};
      String(value || '').split('\\n').forEach((line) => {
        const idx = line.indexOf(':');
        if (idx <= 0) return;
        const key = line.slice(0, idx).trim();
        if (!key) return;
        out[key] = line.slice(idx + 1).trim();
      });
      return out;
    }

    function serializeWebhooks() {
      return Array.from(document.querySelectorAll('.webhook-card')).map((card, index) => ({
        id: card.getAttribute('data-webhook-id') || 'webhook-' + String(index + 1),
        enabled: Boolean(card.querySelector('[data-webhook-enabled]').checked),
        name: card.querySelector('[data-webhook-name]').value.trim(),
        triggerType: card.querySelector('[data-webhook-trigger]').value,
        sender: card.querySelector('[data-webhook-sender]').value.trim(),
        keyword: card.querySelector('[data-webhook-keyword]').value.trim(),
        keywordIsRegex: Boolean(card.querySelector('[data-webhook-keyword-regex]').checked),
        method: card.querySelector('[data-webhook-method]').value,
        url: card.querySelector('[data-webhook-url]').value.trim(),
        regex: card.querySelector('[data-webhook-regex]').value.trim(),
        headers: parseHeaders(card.querySelector('[data-webhook-headers]').value),
        bodyTemplate: card.querySelector('[data-webhook-body]').value,
        sendEntireMessage: Boolean(card.querySelector('[data-webhook-entire]').checked),
      })).filter((rule) => rule.url);
    }

    function toggleWebhookFields(card) {
      const trigger = card.querySelector('[data-webhook-trigger]').value;
      const method = card.querySelector('[data-webhook-method]').value;
      const sendEntire = card.querySelector('[data-webhook-entire]').checked;
      setConditional(card, 'sender', trigger === 'sender');
      setConditional(card, 'keyword', trigger === 'keyword');
      setConditional(card, 'keywordRegex', trigger === 'keyword');
      setConditional(card, 'body', !sendEntire && method !== 'GET' && method !== 'DELETE');
    }

    function setConditional(card, name, visible) {
      card.querySelectorAll('[data-field-for="' + name + '"]').forEach((field) => {
        field.classList.toggle('hidden', !visible);
      });
    }

    async function loadState() {
      const state = await fetch('/api/state').then((r) => r.json());
      hasGroupPin = Boolean(state.hasGroupPin);
      pinNote.textContent = hasGroupPin
        ? 'PIN is set. Enter PIN to unlock group management.'
        : 'No PIN set yet. You can create one below.';
      groupsPanel.classList.add('hidden');
      groupsUnlocked = false;
      unlockedPin = '';

      showImagesInput.checked = state.showImages !== false;
      keywordToggle.checked = state.keywordMode === 'keywords';
      keywordsInput.value = (state.keywords || []).join(', ');
      pulseEnabledInput.checked = Boolean(state.pulseEnabled);
      pulseModeInput.value = state.pulseMode === 'keywords' ? 'keywords' : 'all';
      pulseKeywordsInput.value = (state.pulseKeywords || []).join(', ');
      syncFontSize(state.messageFontSize || 42);
      renderDesktop(state);
      webhooks = Array.isArray(state.webhooks) ? state.webhooks : [];
      renderWebhooks();
      updatePulseUi();
    }

    async function unlockGroups() {
      const pin = groupsPinInput.value.trim();
      const res = await fetch('/api/groups/unlock', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin }),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        statusEl.textContent = body.error || 'PIN is incorrect.';
        return;
      }

      const data = await res.json();
      knownGroups = mergeGroups(data.knownGroups || [], data.watchedGroups || []);
      watchedIds = new Set((data.watchedGroups || []).map((group) => group.id));
      groupKeywords = data.groupKeywords || {};
      groupsUnlocked = true;
      unlockedPin = pin;
      groupsPanel.classList.remove('hidden');
      const settings = await fetch('/api/state', { headers: { 'x-group-pin': pin } }).then(r => r.json());
      webhooks = settings.webhooks || [];
      renderWebhooks();
      statusEl.textContent = 'Groups unlocked.';
      renderGroups();
    }

    unlockGroupsBtn.onclick = unlockGroups;

    refreshGroupsBtn.onclick = async () => {
      if (!groupsUnlocked) return;
      statusEl.textContent = 'Refreshing groups...';
      const res = await fetch('/api/groups/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin: unlockedPin }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        statusEl.textContent = body.error || 'Could not refresh groups.';
        return;
      }
      knownGroups = mergeGroups(body.knownGroups || [], body.watchedGroups || []);
      watchedIds = new Set((body.watchedGroups || []).map((group) => group.id));
      statusEl.textContent = 'Groups refreshed.';
      renderGroups();
    };

    forgotPinBtn.onclick = async () => {
      if (!await confirmReset()) return;
      statusEl.textContent = 'Logging out of WhatsApp and resetting PIN...';
      const res = await fetch('/api/groups/forgot-pin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        statusEl.textContent = body.error || 'Could not reset PIN.';
        return;
      }
      statusEl.textContent = 'PIN reset. Reconnect WhatsApp, then create a new PIN.';
      setTimeout(() => { location.href = '/onboarding'; }, 500);
    };

    groupSearchInput.addEventListener('input', () => {
      groupSearchTerm = groupSearchInput.value || '';
      if (groupsUnlocked) renderGroups();
    });

    groupListEl.addEventListener('input', (event) => {
      if (!groupsUnlocked) return;
      const target = event.target;
      if (!target || target.tagName !== 'INPUT') return;
      const groupId = target.getAttribute('data-group-keywords');
      if (!groupId) return;
      const words = String(target.value || '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      groupKeywords[groupId] = words;
    });

    groupListEl.addEventListener('change', (event) => {
      if (!groupsUnlocked) return;
      const target = event.target;
      if (!target || target.type !== 'checkbox') return;
      const groupId = target.getAttribute('data-group-id');
      if (!groupId) return;
      if (target.checked) watchedIds.add(groupId);
      else watchedIds.delete(groupId);
    });

    addWebhookBtn.onclick = () => {
      webhooks = serializeWebhooks();
      webhooks.push({
        id: 'webhook-' + String(Date.now()),
        enabled: true,
        triggerType: 'all',
        method: 'POST',
        url: '',
        headers: {},
        bodyTemplate: '',
        sendEntireMessage: true,
      });
      renderWebhooks();
    };

    webhookListEl.addEventListener('click', (event) => {
      const target = event.target;
      if (!target || !target.hasAttribute('data-webhook-remove')) return;
      const card = target.closest('.webhook-card');
      if (!card) return;
      const index = Number(card.getAttribute('data-webhook-index'));
      webhooks = serializeWebhooks().filter((_rule, idx) => idx !== index);
      renderWebhooks();
    });

    webhookListEl.addEventListener('change', (event) => {
      const target = event.target;
      if (!target) return;
      const card = target.closest('.webhook-card');
      if (!card) return;
      if (
        target.hasAttribute('data-webhook-trigger') ||
        target.hasAttribute('data-webhook-method') ||
        target.hasAttribute('data-webhook-entire')
      ) {
        toggleWebhookFields(card);
      }
      updateWebhookSummary(card);
    });

    webhookListEl.addEventListener('input', (event) => {
      const target = event.target;
      if (!target || !target.hasAttribute('data-webhook-name')) return;
      const card = target.closest('.webhook-card');
      if (card) updateWebhookSummary(card);
    });

    function updateWebhookSummary(card) {
      const nameEl = card.querySelector('[data-webhook-summary-name]');
      const methodEl = card.querySelector('[data-webhook-summary-method]');
      if (nameEl) nameEl.textContent = card.querySelector('[data-webhook-name]').value.trim() || 'Webhook';
      if (methodEl) methodEl.textContent = card.querySelector('[data-webhook-method]').value;
    }

    function updatePulseUi() {
      const showPulseKeywords = pulseEnabledInput.checked && pulseModeInput.value === 'keywords';
      pulseKeywordsWrap.classList.toggle('hidden', !showPulseKeywords);
    }

    pulseEnabledInput.addEventListener('change', updatePulseUi);
    pulseModeInput.addEventListener('change', updatePulseUi);

    async function saveSettings() {
      const keywords = keywordsInput.value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      const pulseKeywords = pulseKeywordsInput.value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      const pinCurrent = pinCurrentInput.value.trim();
      const pinNew = pinNewInput.value.trim();
      const pinChanged = pinNew.length > 0;

      const payload = {
        showImages: showImagesInput.checked,
        keywordMode: keywordToggle.checked ? 'keywords' : 'all',
        keywords,
        pulseEnabled: pulseEnabledInput.checked,
        pulseMode: pulseModeInput.value === 'keywords' ? 'keywords' : 'all',
        pulseKeywords,
        messageFontSize: Number(fontSizeInput.value || 42),
        minimizeToTray: minimizeToTrayInput.checked,
        secondScreenEnabled: secondScreenEnabledInput.checked,
        secondScreenMonitor: secondScreenMonitorInput.value,
        dashboardPort: desktopApp ? Number(dashboardPortInput.value) || undefined : undefined,
        webhooks: serializeWebhooks(),
        groupPinAuth: unlockedPin,
        groupPinCurrent: pinCurrent,
        groupPinNew: pinNew,
      };

      if (groupsUnlocked) {
        const watchedGroups = knownGroups.filter((group) => watchedIds.has(group.id));
        payload.knownGroups = knownGroups;
        payload.watchedGroups = watchedGroups;
        payload.groupKeywords = groupKeywords;
        payload.groupPinAuth = unlockedPin;
      }

      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        statusEl.textContent = body.error || 'Could not save settings.';
        return;
      }

      const saved = await res.json().catch(() => ({}));
      if (saved.restarting) {
        const nextPort = saved.dashboardPort;
        statusEl.textContent = 'Saved. Restarting on port ' + nextPort + '…';
        // The desktop window reloads by itself; a browser tab follows the dashboard to its new port.
        setTimeout(() => { location.href = location.protocol + '//' + location.hostname + ':' + nextPort + '/settings'; }, 5000);
        return;
      }
      statusEl.textContent = 'Saved.';
      pinCurrentInput.value = '';
      pinNewInput.value = '';
      if (pinChanged) {
        groupsPanel.classList.add('hidden');
        groupsUnlocked = false;
        unlockedPin = '';
      }
      await loadState();
    }

    saveBtn.onclick = saveSettings;
    saveFooterBtn.onclick = saveSettings;

    loadState();

    function mergeGroups(a, b) {
      const byId = new Map();
      [a, b].forEach((list) => {
        (Array.isArray(list) ? list : []).forEach((group) => {
          const id = String(group && group.id || '').trim();
          if (!id) return;
          const name = String(group && group.name || '').trim();
          if (!byId.has(id)) byId.set(id, { id, name: name || id });
          else if (name && byId.get(id).name === id) byId.set(id, { id, name });
        });
      });
      return Array.from(byId.values()).sort((x, y) => x.name.localeCompare(y.name));
    }
  </script>
</body>
</html>`
}
