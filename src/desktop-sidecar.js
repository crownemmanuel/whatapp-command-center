import readline from "node:readline"
import { startCommandCenter } from "./app-runtime.js"

function emit(event) {
  console.log(JSON.stringify(event))
}

// The desktop shell writes newline-delimited JSON (screens, second-screen-state) to stdin.
let app = null
const pendingShellMessages = []
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (app) app.handleDesktopMessage?.(message)
  else pendingShellMessages.push(message)
})

try {
  const sidecarArgs = parseArgs(process.argv.slice(2))
  app = await startCommandCenter({
    args: sidecarArgs.passthrough,
    dataDir: sidecarArgs.dataDir,
    desktop: true,
    host: sidecarArgs.host,
    port: sidecarArgs.port,
    installSignalHandlers: true,
    openDashboard: false,
    onEvent: emit,
  })
  for (const message of pendingShellMessages.splice(0)) app.handleDesktopMessage?.(message)
} catch (error) {
  emit({
    type: "error",
    message: error instanceof Error ? error.message : String(error),
  })
  process.exit(1)
}

function parseArgs(args) {
  const out = {
    dataDir: "",
    host: "127.0.0.1",
    port: 0,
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
      out.port = Number(args[i + 1] || 0)
      i += 1
    } else {
      out.passthrough.push(arg)
    }
  }

  return out
}
