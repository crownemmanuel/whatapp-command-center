import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { publicDownloadManifest } from './download-manifest.mjs'

const source = 'crownemmanuel/whatapp-command-center'
const destination = 'crownemmanuel/whatapp-command-center-downloads'
const tag = process.argv[2]
if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag || '')) throw new Error('Usage: npm run publish:downloads -- v1.0.6')
const gh = (repo, ...args) => execFileSync('gh', args, {
  encoding: 'utf8',
  env: { ...process.env, ...((repo === source ? process.env.SOURCE_GH_TOKEN : process.env.DOWNLOADS_GH_TOKEN)
    ? { GH_TOKEN: repo === source ? process.env.SOURCE_GH_TOKEN : process.env.DOWNLOADS_GH_TOKEN } : {}) },
}).trim()
const metadata = JSON.parse(gh(source, 'release', 'view', tag, '--repo', source, '--json', 'name,body,isDraft,isPrerelease,assets'))
if (metadata.isDraft) throw new Error('Wait for the source release to finish building and publish.')
const repo = JSON.parse(gh(destination, 'repo', 'view', destination, '--json', 'visibility'))
if (repo.visibility !== 'PUBLIC') throw new Error('The downloads repository must be public for automatic updates.')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'whatapp-downloads-'))
try {
  const names = metadata.assets.map(asset => asset.name)
  if (names.some(name => name !== path.basename(name) || !/^(latest\.json|[\w .-]+\.(?:dmg|exe|app\.tar\.gz)(?:\.sig)?)$/.test(name))) {
    throw new Error('Unexpected release asset; refusing to publish files outside the installer set.')
  }
  gh(source, 'release', 'download', tag, '--repo', source, '--dir', temp)
  const manifestPath = path.join(temp, 'latest.json')
  const manifest = publicDownloadManifest(JSON.parse(await fs.readFile(manifestPath, 'utf8')), { tag, source, destination, names, assets: metadata.assets })
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const notesPath = path.join(temp, 'notes.md')
  await fs.writeFile(notesPath, `${metadata.body || metadata.name}\n\n## Install\n- macOS Apple Silicon: aarch64.dmg\n- macOS Intel: x64.dmg\n- Windows: x64-setup.exe\n\nmacOS builds are not Apple-notarized and Windows builds are not Authenticode-signed. Updater packages are signed and verified by the application.\n`)
  let existing
  try { existing = JSON.parse(gh(destination, 'release', 'view', tag, '--repo', destination, '--json', 'isDraft,url')) } catch { /* New release. */ }
  if (existing && !existing.isDraft) {
    console.log(`Already published: ${existing.url}`)
  } else {
    if (!existing) gh(destination, 'release', 'create', tag, '--repo', destination, '--title', metadata.name,
      '--notes-file', notesPath, '--draft', ...(metadata.isPrerelease ? ['--prerelease'] : []))
    gh(destination, 'release', 'upload', tag, '--repo', destination, '--clobber', ...names.map(name => path.join(temp, name)))
    gh(destination, 'release', 'edit', tag, '--repo', destination, '--draft=false', ...(metadata.isPrerelease ? ['--prerelease'] : ['--latest']))
    console.log(`Published https://github.com/${destination}/releases/tag/${tag}`)
  }
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
