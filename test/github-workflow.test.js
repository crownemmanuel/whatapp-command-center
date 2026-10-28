import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"

test("desktop build workflow covers Windows and unsigned macOS", async () => {
  const workflow = await fs.readFile(".github/workflows/desktop-build.yml", "utf8")

  assert.match(workflow, /windows-latest/)
  assert.match(workflow, /macos-latest/)
  assert.doesNotMatch(workflow, /ubuntu-/)
  assert.doesNotMatch(workflow, /appimage/i)
  assert.doesNotMatch(workflow, /linux-x64/)
  const release = await fs.readFile(".github/workflows/release.yml", "utf8")
  assert.match(release, /tags: \["v\*"\]/)
  assert.match(release, /TAURI_SIGNING_PRIVATE_KEY/)
  assert.match(release, /latest.json/)
  assert.doesNotMatch(workflow, /branches:\s*\n\s*-\s*main/)
  assert.match(workflow, /APPLE_SIGNING_IDENTITY:\s+"\-"/)
  assert.match(workflow, /TAURI_TARGET_TRIPLE/)
  assert.match(workflow, /tauri-apps\/tauri-action@v1/)
})
