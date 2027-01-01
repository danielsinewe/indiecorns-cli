import { boundedText } from './discovery.mjs'

const production = 'https://app.indiecorns.com'
const reservedHandles = new Set(['posts', 'jobs', 'companies', 'company', 'articles', 'blog', 'about', 'privacy', 'terms', 'messages', 'collections', 'signup', 'scroll', 'search', 'explore', 'home', 'settings', 'notifications', 'login', 'logout', 'project', 'projects', 'launchpad'])
const allowedActions = { project: ['upvote', 'comment', 'rate'], post: ['like', 'comment'] }
const cleanText = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
const failure = (error, message, httpStatus) => ({ ok: false, readOnly: true, error, message, ...(httpStatus ? { httpStatus } : {}) })
const invalid = () => { throw new Error('Invalid Gold Peerlist response') }

function originFor(address) {
  const url = new URL(address)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Invalid app origin')
  return url.origin
}

export function validatePeerlistQueue(value) {
  if (value?.version !== 1 || value.platform !== 'peerlist' || value.tier !== 'gold' ||
    !['ready', 'partial', 'membership_required'].includes(value.status) || !Array.isArray(value.items) || value.items.length > 500) invalid()
  const viewer = value.viewer
  if (!viewer || typeof viewer.cli !== 'boolean' || typeof viewer.slack !== 'boolean') invalid()
  const points = (viewer.cli ? 50 : 0) + (viewer.slack ? 100 : 0)
  const tier = points >= 100 ? 'gold' : points >= 50 ? 'silver' : 'bronze'
  if (viewer.points !== points || viewer.tier !== tier ||
    (value.status === 'membership_required' ? viewer.slack || value.items.length : !viewer.slack)) invalid()
  let makers
  if (Object.hasOwn(value, 'makers')) {
    if (!Array.isArray(value.makers) || value.makers.length > 200 ||
      (value.status === 'membership_required' && value.makers.length)) invalid()
    const handles = new Set()
    makers = value.makers.map(maker => {
      if (!maker || typeof maker.username !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(maker.username) ||
        reservedHandles.has(maker.username) || handles.has(maker.username)) invalid()
      const projectsUrl = `https://peerlist.io/${maker.username}`
      const postsUrl = `${projectsUrl}/posts`
      if (maker.projectsUrl !== projectsUrl || maker.postsUrl !== postsUrl) invalid()
      handles.add(maker.username)
      return { username: maker.username, projectsUrl, postsUrl }
    }).sort((a, b) => a.username.localeCompare(b.username))
  }
  const seen = new Set()
  const items = value.items.map(item => {
    if (!item || !Object.hasOwn(allowedActions, item.type) || !cleanText(item.title, 240) ||
      typeof item.username !== 'string' || !/^[a-z0-9_-]{1,100}$/.test(item.username) ||
      typeof item.url !== 'string' || item.url.length > 512 || !Array.isArray(item.actions) || !item.actions.length ||
      item.actions.length > allowedActions[item.type].length || new Set(item.actions).size !== item.actions.length ||
      item.actions.some(action => !allowedActions[item.type].includes(action))) invalid()
    const url = new URL(item.url)
    if (url.origin !== 'https://peerlist.io' || url.username || url.password || url.search || url.hash || url.href !== item.url ||
      (item.type === 'project'
        ? !new RegExp(`^/${item.username}/project/[A-Za-z0-9][A-Za-z0-9_-]{0,119}$`).test(url.pathname)
        : !/^\/scroll\/post\/[A-Za-z0-9_-]{1,160}$/.test(url.pathname)) || seen.has(item.url)) invalid()
    seen.add(item.url)
    return { type: item.type, title: item.title, username: item.username, url: item.url, actions: [...item.actions] }
  })
  let counts
  if (Object.hasOwn(value, 'counts')) {
    const c = value.counts
    if (!c || !['all', 'project', 'post'].every(key => Number.isSafeInteger(c[key]) && c[key] >= 0) ||
      c.all !== c.project + c.post || c.all < items.length ||
      c.project < items.filter(item => item.type === 'project').length ||
      c.post < items.filter(item => item.type === 'post').length ||
      (value.status === 'membership_required' && c.all)) invalid()
    counts = { all: c.all, project: c.project, post: c.post }
  }
  let coverage
  if (Object.hasOwn(value, 'coverage')) {
    const c = value.coverage
    if (!c || typeof c !== 'object' || Array.isArray(c) ||
      !['members', 'mappedMembers'].every(key => Number.isSafeInteger(c[key]) && c[key] >= 0) ||
      c.mappedMembers > c.members) invalid()
    coverage = { members: c.members, mappedMembers: c.mappedMembers }
  }
  let nextCursor
  if (Object.hasOwn(value, 'nextCursor')) {
    if (value.nextCursor !== null && (typeof value.nextCursor !== 'string' ||
      !/^[A-Za-z0-9_-]{1,1600}$/.test(value.nextCursor) || !items.length || value.status === 'membership_required')) invalid()
    nextCursor = value.nextCursor
  }
  return { version: 1, platform: 'peerlist', tier: 'gold', status: value.status, viewer: { points, tier, cli: viewer.cli, slack: viewer.slack }, items,
    ...(makers ? { makers } : {}), ...(counts ? { counts } : {}), ...(coverage ? { coverage } : {}), ...(nextCursor !== undefined ? { nextCursor } : {}) }
}

export async function readPeerlistSupport({ appUrl = production, sessionAppUrl, headers, request = fetch }) {
  let origin
  try {
    origin = originFor(appUrl)
    if (origin !== originFor(sessionAppUrl ?? production)) throw new Error('Origin mismatch')
  } catch {
    return failure('app_mismatch', 'Use the app address saved by your CLI login before requesting Gold Peerlist targets.')
  }
  if (!headers || !headers['x-indiecorns-cli-session'] || !headers['x-indiecorns-cli-secret'] ||
    Object.keys(headers).some(name => name.toLowerCase() === 'authorization')) {
    return failure('authorization_required', 'Connect the CLI to the Indiecorns app with indiecorns login. This queue requires an app CLI session.')
  }
  try {
    const items = new Map(), cursors = new Set()
    let queue, bytes = 0
    const signal = AbortSignal.timeout(60_000)
    for (let page = 0; page < 100; page++) {
      const url = new URL('/api/community/peerlist', origin)
      url.searchParams.set('tier', 'gold')
      if (queue?.nextCursor) url.searchParams.set('cursor', queue.nextCursor)
      const response = await request(url, { method: 'GET', headers, redirect: 'error', signal })
      if (!response.ok) {
        await response.body?.cancel()
        return response.status === 401 || response.status === 403
          ? failure('authorization_required', 'Your app CLI authorization needs attention. Run indiecorns login to reconnect.', response.status)
          : failure('queue_unavailable', 'Gold Peerlist targets are temporarily unavailable. Try again later.', response.status)
      }
      let current
      try {
        const body = await boundedText(response, 524288)
        bytes += Buffer.byteLength(body)
        if (bytes > 8 * 1024 * 1024) return failure('queue_capacity', 'The Gold Peerlist queue exceeded the CLI read limit. Use the app to browse it.')
        current = validatePeerlistQueue(JSON.parse(body))
        if (queue && (current.status === 'membership_required' ||
          JSON.stringify(current.viewer) !== JSON.stringify(queue.viewer) ||
          JSON.stringify(current.makers) !== JSON.stringify(queue.makers) ||
          JSON.stringify(current.counts) !== JSON.stringify(queue.counts) ||
          JSON.stringify(current.coverage) !== JSON.stringify(queue.coverage))) invalid()
        const priorSize = items.size
        for (const item of current.items) {
          const prior = items.get(item.url)
          if (prior && JSON.stringify(prior) !== JSON.stringify(item)) invalid()
          items.set(item.url, item)
        }
        if (items.size > 20000) return failure('queue_capacity', 'The Gold Peerlist queue exceeded the CLI read limit. Use the app to browse it.')
        if (current.counts && current.counts.all < items.size) invalid()
        if (current.nextCursor && (cursors.has(current.nextCursor) || items.size === priorSize)) invalid()
        if (!current.nextCursor && current.counts) {
          const totals = { all: items.size, project: 0, post: 0 }
          for (const item of items.values()) totals[item.type]++
          if (['all', 'project', 'post'].some(key => totals[key] !== current.counts[key])) invalid()
        }
      } catch {
        return failure('invalid_response', 'The app did not return a valid Gold Peerlist queue. No targets were returned.')
      }
      queue = { ...current, status: queue?.status === 'partial' ? 'partial' : current.status }
      if (!current.nextCursor) return { ok: true, readOnly: true, ...queue, items: [...items.values()] }
      cursors.add(current.nextCursor)
    }
    return failure('queue_capacity', 'The Gold Peerlist queue exceeded the CLI read limit. Use the app to browse it.')
  } catch {
    return failure('queue_unavailable', 'Gold Peerlist targets are temporarily unavailable. Try again later.')
  }
}

export function peerlistRecordTemplates(item, appUrl = production) {
  return item.actions.map(action => action === 'rate'
    ? { action, ratingRequired: true, allowedRatings: [1, 2, 3, 4, 5] }
    : {
      action,
      commandTemplate: `npx indiecorns record peerlist --type ${action} --target ${item.username} --target-type ${item.type} --target-url ${item.url} --app-url ${appUrl}`,
    })
}
