import assert from 'node:assert/strict'
import test from 'node:test'
import { publicDownloadManifest } from '../scripts/download-manifest.mjs'
const options = { tag: 'v1.0.6', source: 'owner/private-source', destination: 'owner/public-downloads', names: ['arm.tar.gz', 'intel.tar.gz', 'setup.exe'] }
const manifest = { version: '1.0.6', platforms: Object.fromEntries(['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64'].map((platform, index) => [platform, { signature: 'signed-' + platform, url: `https://github.com/owner/private-source/releases/download/v1.0.6/${options.names[index]}` }])) }
test('public updater manifest points only to copied public assets and preserves signatures', () => {
  const result = publicDownloadManifest(manifest, options)
  for (const [platform, entry] of Object.entries(result.platforms)) {
    assert.equal(entry.signature, manifest.platforms[platform].signature)
    assert.ok(entry.url.startsWith('https://github.com/owner/public-downloads/releases/download/v1.0.6/'))
    assert.ok(manifest.platforms[platform].url.includes('/private-source/'))
  }
})
test('public publisher rejects incomplete manifests, wrong versions, and unexpected sources', () => {
  assert.throws(() => publicDownloadManifest({ ...manifest, version: '1.0.5' }, options), /version/)
  assert.throws(() => publicDownloadManifest({ ...manifest, platforms: {} }, options), /signature/)
  assert.throws(() => publicDownloadManifest(manifest, { ...options, names: [] }), /missing asset/)
  const changed = structuredClone(manifest)
  changed.platforms['darwin-aarch64'].url = 'https://other.test/arm.tar.gz'
  assert.throws(() => publicDownloadManifest(changed, options), /source URL/)
})
