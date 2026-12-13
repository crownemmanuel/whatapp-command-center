import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs/promises"
import net from "node:net"
import path from "node:path"
import readline from "node:readline"
import { getDataDir, loadConfig, saveConfig } from "./config-store.js"
import { startCommandCenter } from "./app-runtime.js"

const LOCK_FILE = "backend.lock"
const SHUTDOWN_TIMEOUT_MS = 2500

function emit(event) {
  console.log(JSON.stringify(event))
}

// The desktop shell writes newline-delimited JSON (screens, second-screen-state, shutdown) to stdin.
let app = null
let stopping = false
const shutdownToken = randomBytes(24).toString("hex")
const pendingShellMessages = []

const stdin = readline.createInterface({ input: process.stdin })
stdin.on("line", (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message?.type === "shutdown") {
    void stop("shell")
    return
  }
  if (app) app.handleDesktopMessage?.(message)
  else pendingShellMessages.push(message)
})
// stdin closes when the desktop shell exits for any reason, including a crash or being
// killed from Task Manager. The backend must never outlive the app and keep holding its port.
stdin.on("close", () => {
  void stop("shell-exited")
})

process.on("SIGINT", () => void stop("SIGINT"))
process.on("SIGTERM", () => void stop("SIGTERM"))
process.on("SIGHUP", () => void stop("SIGHUP"))

const sidecarArgs = parseArgs(process.argv.slice(2))
if (sidecarArgs.dataDir) process.env.WACC_DATA_DIR = sidecarArgs.dataDir
const lockPath = path.join(getDataDir(), LOCK_FILE)

try {
  let config = await loadConfig()
  if (sidecarArgs.port && sidecarArgs.savePort && sidecarArgs.port !== config.dashboardPort) {
    config = await saveConfig({ ...config, dashboardPort: sidecarArgs.port })
  }
  const port = sidecarArgs.port || config.dashboardPort
  const host = sidecarArgs.host

  if (!(await isPortFree(port, host))) {
    // Usually a backend left behind by an earlier run of this app. Ask it to stop first.
    await stopStaleBackend(port)
  }

  try {
    app = await startCommandCenter({
      args: sidecarArgs.passthrough,
      dataDir: sidecarArgs.dataDir,
      desktop: true,
      host,
      port,
      installSignalHandlers: false,
      openDashboard: false,
      shutdownToken,
      onEvent: emit,
    })
  } catch (error) {
    if (error?.code === "EADDRINUSE") {
      const suggestedPort = await findFreePort(port + 1, host)
      emit({
        type: "error",
        code: "port-in-use",
        port,
        suggestedPort,
        message: `Port ${port} is already in use by another program. Choose a different port to start the command center.`,
      })
      await exitSoon(1)
    }
    throw error
  }

  await writeLock(port)
  for (const message of pendingShellMessages.splice(0)) app.handleDesktopMessage?.(message)
} catch (error) {
  emit({
    type: "error",
    message: error instanceof Error ? error.message : String(error),
  })
  await exitSoon(1)
}

async function stop(reason) {
  if (stopping) return
  stopping = true
  // The shutdown is waited on only so the session is saved cleanly; never let it hang the exit.
  const force = setTimeout(() => process.exit(0), SHUTDOWN_TIMEOUT_MS)
  force.unref()
  try {
    if (app) await app.shutdown(reason)
  } catch {
    // Exiting anyway.
  }
  await removeLock()
  process.exit(0)
}

async function exitSoon(code) {
  // Let stdout flush so the shell receives the error event.
  await new Promise((resolve) => setTimeout(resolve, 50))
  process.exit(code)
}

async function writeLock(port) {
  const lock = { pid: process.pid, port, token: shutdownToken, startedAt: new Date().toISOString() }
  try {
    await fs.writeFile(lockPath, JSON.stringify(lock), { encoding: "utf8", mode: 0o600 })
  } catch {
    // The lock only helps recover from a crash; running without one is fine.
  }
}

async function removeLock() {
  try {
    const lock = JSON.parse(await fs.readFile(lockPath, "utf8"))
    if (lock.pid === process.pid) await fs.rm(lockPath, { force: true })
  } catch {
    // Nothing to remove.
  }
}

async function readLock() {
  try {
    const lock = JSON.parse(await fs.readFile(lockPath, "utf8"))
    if (!Number.isInteger(lock.pid) || !Number.isInteger(lock.port) || typeof lock.token !== "string") return null
    return lock
  } catch {
    return null
  }
}

/**
 * Stops a backend that an earlier run of this app left on `port`. Only the process recorded in this
 * app's own lock file is touched: first politely over HTTP with its secret token, and if it does not
 * answer, by PID once its executable is confirmed to be this app's Node sidecar.
 */
async function stopStaleBackend(port) {
  const lock = await readLock()
  if (!lock || lock.port !== port || lock.pid === process.pid) return false

  try {
    await fetch(`http://127.0.0.1:${port}/api/desktop/shutdown`, {
      method: "POST",
      headers: { "x-wacc-shutdown-token": lock.token },
      signal: AbortSignal.timeout(1500),
    })
  } catch {
    // Not answering; fall back to the process check below.
  }
  if (await waitForPort(port, 3000)) return true

  if (await isOurSidecar(lock.pid)) {
    try {
      process.kill(lock.pid)
    } catch {
      // Already gone.
    }
  }
  return waitForPort(port, 3000)
}

async function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isPortFree(port, sidecarArgs.host)) return true
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return isPortFree(port, sidecarArgs.host)
}

function isOurSidecar(pid) {
  return new Promise((resolve) => {
    const done = (error, stdout) => {
      if (error) return resolve(false)
      const text = String(stdout || "").toLowerCase()
      resolve(text.includes("wacc-node"))
    }
    if (process.platform === "win32") {
      execFile("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true }, done)
    } else {
      execFile("ps", ["-p", String(pid), "-o", "comm="], done)
    }
  })
}

function isPortFree(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.unref()
    probe.once("error", () => resolve(false))
    probe.listen(port, host, () => probe.close(() => resolve(true)))
  })
}

async function findFreePort(start, host) {
  for (let candidate = start; candidate < start + 50 && candidate <= 65535; candidate += 1) {
    if (await isPortFree(candidate, host)) return candidate
  }
  return 0
}

function parseArgs(args) {
  const out = {
    dataDir: "",
    host: "127.0.0.1",
    port: 0,
    savePort: false,
    passthrough: [],
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === "--data-dir") {
      out.dataDir = args[i + 1] || ""
      i += 1
    } else if (arg === "--host") {
      out.host = args[i + 1] || out.host
      i += 1
    } else if (arg === "--port") {
      const port = Number(args[i + 1] || 0)
      out.port = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0
      i += 1
    } else if (arg === "--save-port") {
      out.savePort = true
    } else {
      out.passthrough.push(arg)
    }
  }

  return out
}
