export function publicDownloadManifest(manifest, { tag, source, destination, names, assets = [] }) {
  if (manifest.version !== tag.slice(1)) throw new Error('Updater manifest version does not match the release tag.')
  for (const platform of ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64']) {
    if (!manifest.platforms?.[platform]?.signature) throw new Error(`Missing signature for ${platform}`)
  }
  const result = structuredClone(manifest)
  for (const entry of Object.values(result.platforms)) {
    const url = new URL(entry.url)
    let filename
    if (url.protocol === 'https:' && url.hostname === 'api.github.com' && url.pathname.startsWith(`/repos/${source}/releases/assets/`)) {
      filename = assets.find(asset => asset.apiUrl === entry.url)?.name
      if (!filename) throw new Error('Updater API URL does not belong to this release')
    } else if (url.protocol === 'https:' && url.hostname === 'github.com' && url.pathname.startsWith(`/${source}/releases/download/${tag}/`)) {
      filename = decodeURIComponent(url.pathname.split('/').pop())
    } else {
      throw new Error('Unexpected updater source URL')
    }
    if (!names.includes(filename)) throw new Error(`Updater references a missing asset: ${filename}`)
    entry.url = `https://github.com/${destination}/releases/download/${tag}/${encodeURIComponent(filename)}`
  }
  return result
}
