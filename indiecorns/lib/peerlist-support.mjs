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
  return { version: 1, platform: 'peerlist', tier: 'gold', status: value.status, viewer: { points, tier, cli: viewer.cli, slack: viewer.slack }, items, ...(makers ? { makers } : {}) }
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
    const url = new URL('/api/community/peerlist', origin)
    url.searchParams.set('tier', 'gold')
    const response = await request(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(30_000) })
    if (!response.ok) {
      await response.body?.cancel()
      return response.status === 401 || response.status === 403
        ? failure('authorization_required', 'Your app CLI authorization needs attention. Run indiecorns login to reconnect.', response.status)
        : failure('queue_unavailable', 'Gold Peerlist targets are temporarily unavailable. Try again later.', response.status)
    }
    let queue
    try { queue = validatePeerlistQueue(JSON.parse(await boundedText(response, 524288))) }
    catch { return failure('invalid_response', 'The app did not return a valid Gold Peerlist queue. No targets were returned.') }
    return { ok: true, readOnly: true, ...queue }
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
