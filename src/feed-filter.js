// Display subscriptions are independent of the command center's display preferences.
export function groupSlug(group) {
  return String(group.name || group.id).normalize('NFKD').toLowerCase()
    .replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
}

export function subscriptionFromUrl(url) {
  return { group: url.searchParams.get('group') || '', tag: (url.searchParams.get('tag') || '').replace(/^#/, '').toLowerCase() }
}

export function matchesSubscription(message, subscription, groups) {
  const { group, tag } = subscription
  if (group) {
    // IDs always work; ambiguous names fail closed rather than mix two groups.
    const candidates = groups.filter((item) => item.id === group || groupSlug(item) === group || item.name.toLowerCase() === group.toLowerCase())
    if (candidates.length !== 1 || message.chatId !== candidates[0].id) return false
  }
  if (!groups.some((item) => item.id === message.chatId)) return false
  if (!tag) return true
  const tags = String(message.text || '').match(/#[\p{L}\p{N}_-]+/gu) || []
  return tags.some((value) => value.slice(1).toLowerCase() === tag)
}

export function matchesDisplay(message, subscription, state) {
  if (!matchesSubscription(message, subscription, state.watchedGroups || [])) return false
  if (subscription.group || subscription.tag || state.keywordMode !== 'keywords') return true
  const words = state.groupKeywords?.[message.chatId]?.length ? state.groupKeywords[message.chatId] : state.keywords || []
  return words.length === 0 || words.some((word) => String(message.text || '').toLowerCase().includes(word.toLowerCase()))
}

export function publicState(state, subscription = { group: '', tag: '' }) {
  const { knownGroups, webhooks, groupKeywords, ...safe } = state
  const groups = state.watchedGroups || []
  return {
    ...safe,
    watchedGroups: subscription.group ? groups.filter((group) => matchesSubscription({ chatId: group.id }, { ...subscription, tag: '' }, groups)) : groups,
    messages: (state.messages || []).filter((message) => matchesDisplay(message, subscription, state)),
    subscription,
  }
}
