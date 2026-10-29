export function publicDownloadManifest(manifest, { tag, source, destination, names }) {
  if (manifest.version !== tag.slice(1)) throw new Error('Updater manifest version does not match the release tag.')
  for (const platform of ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64']) {
    if (!manifest.platforms?.[platform]?.signature) throw new Error(`Missing signature for ${platform}`)
  }
  const result = structuredClone(manifest)
  for (const entry of Object.values(result.platforms)) {
    const url = new URL(entry.url)
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || !url.pathname.startsWith(`/${source}/releases/download/${tag}/`)) {
      throw new Error('Unexpected updater source URL')
    }
    const filename = decodeURIComponent(url.pathname.split('/').pop())
    if (!names.includes(filename)) throw new Error(`Updater references a missing asset: ${filename}`)
    entry.url = `https://github.com/${destination}/releases/download/${tag}/${encodeURIComponent(filename)}`
  }
  return result
}
