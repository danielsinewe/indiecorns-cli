import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { readPeerlistSupport, validatePeerlistQueue, peerlistRecordTemplates } from '../indiecorns/lib/peerlist-support.mjs'

const headers = { 'x-indiecorns-cli-session': 'SESSION_FIXTURE', 'x-indiecorns-cli-secret': 'SECRET_FIXTURE' }
const item = () => ({ type: 'project', title: 'A useful product', username: 'maker', url: 'https://peerlist.io/maker/project/useful-product', actions: ['upvote', 'comment', 'rate'] })
const queue = () => ({ version: 1, platform: 'peerlist', tier: 'gold', status: 'ready', viewer: { points: 150, tier: 'gold', cli: true, slack: true }, items: [item()] })
const runCli = (home, args, extraEnvironment = {}) => new Promise((resolveRun, reject) => {
  const child = spawn(process.execPath, [resolve('indiecorns/bin/indiecorns.mjs'), 'support', ...args, '--no-telemetry'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', INDIECORNS_TOKEN: '', INDIECORNS_TELEMETRY_DISABLED: '1', INDIECORNS_APP_URL: '', ...extraEnvironment },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('close', code => resolveRun({ code, stdout, stderr }))
})

test('Gold queue validation preserves only its public fields and discretionary actions', () => {
  const data = queue()
  data.private = 'must never appear'
  data.items[0].private = 'must never appear'
  data.viewer.private = 'must never appear'
  assert.deepEqual(validatePeerlistQueue(data), queue())
  const post = { type: 'post', title: 'A member update', username: 'maker', url: 'https://peerlist.io/scroll/post/ACT123', actions: ['like', 'comment'] }
  assert.deepEqual(validatePeerlistQueue({ ...data, status: 'partial', items: [post] }).items, [post])
  const mixedCaseProject = { ...item(), url: 'https://peerlist.io/maker/project/MyTool-v2' }
  assert.deepEqual(validatePeerlistQueue({ ...data, items: [mixedCaseProject] }).items, [mixedCaseProject])
  const templates = peerlistRecordTemplates(item())
  assert.match(templates[0].commandTemplate, /record peerlist --type upvote --target maker --target-type project --target-url https:\/\/peerlist.io\/maker\/project\/useful-product/)
  const rating = templates.find(entry => entry.action === 'rate')
  assert.equal(rating.commandTemplate, undefined)
  assert.deepEqual(rating.allowedRatings, [1, 2, 3, 4, 5])
  assert.equal(rating.ratingRequired, true)
})

test('maker navigation accepts old queues and strips fields while rejecting forged or ineligible makers', () => {
  const maker = username => ({ username, projectsUrl: `https://peerlist.io/${username}`, postsUrl: `https://peerlist.io/${username}/posts` })
  assert.equal('makers' in validatePeerlistQueue(queue()), false)
  const value = { ...queue(), items: [], makers: [{ ...maker('zed'), private: 'PRIVATE', actions: ['upvote'] }, maker('alpha')] }
  assert.deepEqual(validatePeerlistQueue(value).makers, [maker('alpha'), maker('zed')])
  assert.deepEqual(validatePeerlistQueue({ ...queue(), makers: [] }).makers, [])
  const corruptions = [
    value => { value.makers = null },
    value => { value.makers = Array.from({ length: 201 }, (_, i) => maker(`maker${i}`)) },
    value => { value.makers.push(maker('maker')) },
    value => { value.makers[0].username = 'Maker' },
    value => { value.makers[0] = maker('x'.repeat(65)) },
    value => { value.makers[0].projectsUrl += '/' },
    value => { value.makers[0].postsUrl += '?token=PRIVATE' },
    value => { value.makers[0].projectsUrl = 'https://peerlist.io.evil.test/maker' },
    value => { value.makers[0].postsUrl = 'https://private@peerlist.io/maker/posts' },
    value => { value.makers[0].postsUrl = 'https://peerlist.io/other/posts' },
    value => { value.makers[0].projectsUrl = 'https://peerlist.io/%6daker' },
    value => { value.status = 'membership_required'; value.viewer = { points: 50, tier: 'silver', cli: true, slack: false }; value.items = [] },
  ]
  for (const corrupt of corruptions) {
    const value = { ...queue(), makers: [maker('maker')] }
    corrupt(value)
    assert.throws(() => validatePeerlistQueue(value))
  }
  for (const handle of ['posts', 'jobs', 'companies', 'company', 'articles', 'blog', 'about', 'privacy', 'terms', 'messages', 'collections', 'signup', 'scroll', 'search', 'explore', 'home', 'settings', 'notifications', 'login', 'logout', 'project', 'projects', 'launchpad']) {
    assert.throws(() => validatePeerlistQueue({ ...queue(), makers: [maker(handle)] }))
  }
})

test('invalid eligibility, unknown actions, forged URLs and repeated targets fail closed', () => {
  const corruptions = [
    value => { value.tier = 'silver' },
    value => { value.version = 2 },
    value => { value.viewer.points = 100 },
    value => { value.viewer.tier = 'silver' },
    value => { value.viewer.slack = false },
    value => { value.status = 'membership_required' },
    value => { value.items.push(item()) },
    value => { value.items[0].username = 'someone-else' },
    value => { value.items[0].url = 'https://peerlist.io/Maker/project/MyTool-v2' },
    value => { value.items[0].actions = ['follow'] },
    value => { value.items[0].actions = ['upvote', 'upvote'] },
    value => { value.items[0].actions = [] },
    value => { value.items[0].title = 'Title\u001b[31m' },
    value => { value.items[0].url += '?token=private' },
    value => { value.items[0].url += '#fragment' },
    value => { value.items[0].url = 'https://peerlist.io.evil.test/maker/project/useful-product' },
    value => { value.items[0].url = 'https://private@peerlist.io/maker/project/useful-product' },
    value => { value.items[0].url = 'https://peerlist.io/maker/project/useful-product/extra' },
    value => { value.items[0].url = 'https://peerlist.io/maker/project/%75seful-product' },
    value => { value.items[0].url = 'https://peerlist.io/maker' },
  ]
  for (const corrupt of corruptions) {
    const value = queue()
    corrupt(value)
    assert.throws(() => validatePeerlistQueue(value))
  }
  const membership = { ...queue(), status: 'membership_required', viewer: { cli: true, slack: false, tier: 'silver', points: 50 }, items: [] }
  assert.deepEqual(validatePeerlistQueue(membership), membership)
})

test('credentials stay with their saved app origin and unsupported credentials never reach the network', async () => {
  let calls = 0
  const request = async () => { calls++; return Response.json(queue()) }
  for (const options of [
    { appUrl: 'https://unknown.example' },
    { appUrl: 'https://app.indiecorns.com/private' },
    { appUrl: 'https://app.indiecorns.com?token=private' },
    { appUrl: 'http://app.indiecorns.com' },
    { appUrl: 'https://private@app.indiecorns.com' },
    { appUrl: 'http://127.0.0.1:4567' },
    { headers: { ...headers, Authorization: 'Bearer PRIVATE' } },
    { headers: { 'x-indiecorns-cli-session': headers['x-indiecorns-cli-session'] } },
    { headers: null },
  ]) {
    const result = await readPeerlistSupport({ headers, request, ...options })
    assert.equal(result.ok, false)
    assert.equal('items' in result, false)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SECRET_FIXTURE|SESSION_FIXTURE/)
  }
  assert.equal(calls, 0)
  const result = await readPeerlistSupport({ headers, request: async (url, options) => {
    calls++
    assert.equal(url.href, 'https://app.indiecorns.com/api/community/peerlist?tier=gold')
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.deepEqual(options.headers, headers)
    return Response.json(queue())
  } })
  assert.equal(result.ok, true)
  assert.equal(result.readOnly, true)
})

test('HTTP, oversized, malformed and transport failures yield zero targets', async () => {
  for (const status of [401, 403, 404, 429, 503]) {
    const result = await readPeerlistSupport({ headers, request: async () => new Response('private failure', { status }) })
    assert.equal(result.ok, false)
    assert.equal(result.httpStatus, status)
    assert.equal('items' in result, false)
    assert.doesNotMatch(JSON.stringify(result), /private failure/)
  }
  for (const request of [
    async () => new Response('not json'),
    async () => Response.json({ ...queue(), tier: 'silver' }),
    async () => new Response('x'.repeat(524289)),
    async () => { throw new Error('SECRET_FIXTURE') },
  ]) {
    const result = await readPeerlistSupport({ headers, request })
    assert.equal(result.ok, false)
    assert.equal('items' in result, false)
    assert.doesNotMatch(JSON.stringify(result), /SECRET_FIXTURE/)
  }
})

test('optional profile coverage keeps only public safe counts independently of source status', () => {
  assert.equal(Object.hasOwn(validatePeerlistQueue(queue()), 'coverage'), false)
  for (const coverage of [{ members: 0, mappedMembers: 0 }, { members: 8, mappedMembers: 4 }, { members: 8, mappedMembers: 8 }]) {
    for (const status of ['ready', 'partial']) {
      const result = validatePeerlistQueue({ ...queue(), items: [], status, coverage: { ...coverage, private: 'PRIVATE' } })
      assert.deepEqual(result.coverage, coverage)
      assert.equal(result.status, status)
    }
  }
  for (const coverage of [undefined, null, [], {}, { members: 8 }, { members: 8, mappedMembers: -1 },
    { members: -1, mappedMembers: 0 }, { members: 8.5, mappedMembers: 4 }, { members: 8, mappedMembers: 4.5 },
    { members: 4, mappedMembers: 8 }, { members: Number.MAX_SAFE_INTEGER + 1, mappedMembers: 0 },
    { members: 8, mappedMembers: '4' }]) {
    assert.throws(() => validatePeerlistQueue({ ...queue(), coverage }))
  }
})

test('coverage is stable across continuation pages after private fields are stripped', async () => {
  const counts = { all: 2, project: 2, post: 0 }
  const first = { ...queue(), items: [indexedItem(0)], counts, nextCursor: 'page_2' }
  const last = { ...queue(), items: [indexedItem(1)], counts, nextCursor: null }
  for (const [left, right, ok] of [
    [{ members: 8, mappedMembers: 4, private: 'FIRST' }, { members: 8, mappedMembers: 4, private: 'SECOND' }, true],
    [{ members: 8, mappedMembers: 4 }, { members: 8, mappedMembers: 5 }, false],
    [{ members: 8, mappedMembers: 4 }, undefined, false],
    [undefined, { members: 8, mappedMembers: 4 }, false],
    [{ members: 8, mappedMembers: 4 }, null, false],
  ]) {
    let calls = 0
    const result = await readPeerlistSupport({ headers, request: async () => {
      const page = ++calls === 1 ? { ...first } : { ...last }
      const coverage = calls === 1 ? left : right
      if (coverage !== undefined) page.coverage = coverage
      return Response.json(page)
    } })
    assert.equal(result.ok, ok)
    if (ok) assert.deepEqual(result.coverage, { members: 8, mappedMembers: 4 })
    else { assert.equal(result.error, 'invalid_response'); assert.equal('items' in result, false) }
  }
})

test('continuation metadata is validated and private fields are stripped', () => {
  const data = { ...queue(), counts: { all: 2, project: 1, post: 1, private: 'PRIVATE' }, nextCursor: 'opaque_cursor' }
  assert.deepEqual(validatePeerlistQueue(data).counts, { all: 2, project: 1, post: 1 })
  assert.equal(validatePeerlistQueue(data).nextCursor, 'opaque_cursor')
  assert.equal(validatePeerlistQueue({ ...data, nextCursor: null }).nextCursor, null)
  for (const update of [
    { counts: { all: 2, project: 1, post: 0 } },
    { counts: { all: -1, project: 0, post: -1 } },
    { counts: { all: 1, project: 0, post: 1 } },
    { counts: { all: 1.5, project: 1.5, post: 0 } },
    { counts: null },
    { nextCursor: 'https://other.example/PRIVATE' },
    { nextCursor: 'x'.repeat(1601) },
    { nextCursor: '' },
    { nextCursor: 1 },
    { items: [] },
  ]) assert.throws(() => validatePeerlistQueue({ ...data, ...update }))
})

const indexedItem = index => ({ ...item(), url: `https://peerlist.io/maker/project/product-${index}`, title: `Product ${index}` })

test('all continuation pages are read from the saved origin and overlap is deduplicated', async () => {
  const counts = { all: 401, project: 401, post: 0 }
  const all = Array.from({ length: 401 }, (_, index) => indexedItem(index))
  const pages = [
    { ...queue(), counts, items: all.slice(0, 200), nextCursor: 'page_2' },
    { ...queue(), counts, items: all.slice(199, 399), nextCursor: 'page_3', status: 'partial' },
    { ...queue(), counts, items: all.slice(399), nextCursor: null },
  ]
  const urls = [], signals = []
  const result = await readPeerlistSupport({ headers, request: async (url, options) => {
    urls.push(url.href); signals.push(options.signal)
    assert.deepEqual(options.headers, headers); assert.equal(options.redirect, 'error')
    return Response.json(pages.shift())
  } })
  assert.equal(result.ok, true); assert.equal(result.status, 'partial')
  assert.deepEqual(result.items, all); assert.deepEqual(result.counts, counts); assert.equal(result.nextCursor, null)
  assert.deepEqual(urls, [
    'https://app.indiecorns.com/api/community/peerlist?tier=gold',
    'https://app.indiecorns.com/api/community/peerlist?tier=gold&cursor=page_2',
    'https://app.indiecorns.com/api/community/peerlist?tier=gold&cursor=page_3',
  ])
  assert.ok(signals.every(signal => signal === signals[0]))
})

test('a later invalid, expired or changed page discards all accumulated targets', async () => {
  const counts = { all: 2, project: 2, post: 0 }
  const first = { ...queue(), counts, items: [indexedItem(0)], nextCursor: 'page_2' }
  const final = { ...queue(), counts, items: [indexedItem(1)], nextCursor: null }
  for (const later of [
    () => new Response('private failure', { status: 401 }),
    () => new Response('private failure', { status: 503 }),
    () => Response.json({ ...final, viewer: { cli: false, slack: true, points: 100, tier: 'gold' } }),
    () => Response.json({ ...final, status: 'membership_required', viewer: { cli: true, slack: false, points: 50, tier: 'silver' }, items: [], counts: { all: 0, project: 0, post: 0 } }),
    () => Response.json({ ...final, counts: { all: 3, project: 3, post: 0 } }),
    () => Response.json({ ...final, items: [{ ...indexedItem(0), title: 'Conflicting project' }] }),
    () => Response.json({ ...final, nextCursor: 'page_2' }),
    () => Response.json({ ...final, items: [indexedItem(0)], nextCursor: 'page_3' }),
    () => new Response('invalid'),
  ]) {
    let calls = 0
    const result = await readPeerlistSupport({ headers, request: async () => ++calls === 1 ? Response.json(first) : later() })
    assert.equal(result.ok, false); assert.equal('items' in result, false); assert.equal(calls, 2)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SECRET_FIXTURE|SESSION_FIXTURE|private failure/)
  }
})

test('continuation stops at the page budget with an explicit capacity error', async () => {
  let calls = 0
  const result = await readPeerlistSupport({ headers, request: async () => {
    calls++
    return Response.json({ ...queue(), items: [indexedItem(calls)], nextCursor: `page_${calls}` })
  } })
  assert.equal(calls, 100); assert.equal(result.error, 'queue_capacity'); assert.equal('items' in result, false)
})

test('terminal pages must account for every advertised distinct item and item type', async () => {
  for (const scenario of [
    { counts: { all: 2, project: 2, post: 0 }, later: [indexedItem(0)] },
    { counts: { all: 2, project: 2, post: 0 }, later: [] },
    { counts: { all: 2, project: 1, post: 1 }, later: [indexedItem(1)] },
  ]) {
    const pages = [
      { ...queue(), counts: scenario.counts, items: [indexedItem(0)], nextCursor: 'page_2' },
      { ...queue(), counts: scenario.counts, items: scenario.later, nextCursor: null },
    ]
    let calls = 0
    const result = await readPeerlistSupport({ headers, request: async () => Response.json(pages[calls++]) })
    assert.equal(calls, 2)
    assert.equal(result.ok, false)
    assert.equal(result.error, 'invalid_response')
    assert.equal('items' in result, false)
  }
  const missing = await readPeerlistSupport({ headers, request: async () => Response.json({ ...queue(), counts: { all: 2, project: 2, post: 0 }, nextCursor: null }) })
  assert.equal(missing.error, 'invalid_response')
  assert.equal('items' in missing, false)
  assert.equal((await readPeerlistSupport({ headers, request: async () => Response.json(queue()) })).ok, true)
})

test('real CLI reads only the Gold endpoint and keeps plain, JSON, agent and failure output scoped', async t => {
  const home = await mkdtemp(join(tmpdir(), 'indiecorns-gold-cli-'))
  let data = queue(), status = 200
  data.items[0].url = 'https://peerlist.io/maker/project/MyTool-v2'
  const requests = []
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, session: request.headers['x-indiecorns-cli-session'] })
    assert.equal(request.headers['x-indiecorns-cli-secret'], headers['x-indiecorns-cli-secret'])
    assert.equal(request.headers.authorization, undefined)
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(Array.isArray(data) ? data[new URL(request.url, 'http://localhost').searchParams.has('cursor') ? 1 : 0] : data))
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(async () => { await new Promise(resolveClose => server.close(resolveClose)); await rm(home, { recursive: true, force: true }) })
  const appUrl = `http://127.0.0.1:${server.address().port}`
  await mkdir(join(home, '.indiecorns'))
  await writeFile(join(home, '.indiecorns/config.json'), JSON.stringify({ browserSession: { appUrl, cliSessionId: headers['x-indiecorns-cli-session'], cliSecret: headers['x-indiecorns-cli-secret'] } }))
  const args = ['peerlist', '--app-url', appUrl]
  for (const format of ['--json', '--agent']) {
    const result = await runCli(home, [...args, '--tier', 'gold', format])
    assert.equal(result.code, 0, result.stderr)
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.tier, 'gold')
    assert.equal(parsed.readOnly, true)
    assert.equal(parsed.items.length, 1)
    assert.equal(parsed.items[0].url, data.items[0].url)
    assert.deepEqual(parsed.items[0].recordTemplates[2], { action: 'rate', ratingRequired: true, allowedRatings: [1, 2, 3, 4, 5] })
    assert.doesNotMatch(result.stdout, /SECRET_FIXTURE|SESSION_FIXTURE|community-open/)
  }
  const plain = await runCli(home, args)
  assert.equal(plain.code, 0, plain.stderr)
  assert.match(plain.stdout, /Peerlist · Gold members · 1 available/)
  assert.match(plain.stdout, /rate \(choose 1–5\)/)
  data = { ...queue(), items: [], makers: [{ username: 'maker', projectsUrl: 'https://peerlist.io/maker', postsUrl: 'https://peerlist.io/maker/posts', private: 'PRIVATE' }] }
  for (const format of ['--json', '--agent']) {
    const makerResult = await runCli(home, [...args, format])
    assert.equal(makerResult.code, 0, makerResult.stderr)
    const parsed = JSON.parse(makerResult.stdout)
    assert.equal(parsed.makers.length, 1)
    assert.deepEqual(Object.keys(parsed.makers[0]).sort(), ['postsUrl', 'projectsUrl', 'username'])
    assert.deepEqual(parsed.items, [])
    assert.match(parsed.readerInstruction, /Confirm each direct work URL belongs to that maker/)
    assert.doesNotMatch(makerResult.stdout, /PRIVATE/)
  }
  const makerPlain = await runCli(home, args)
  assert.equal(makerPlain.code, 0)
  assert.match(makerPlain.stdout, /Projects https:\/\/peerlist.io\/maker · Posts https:\/\/peerlist.io\/maker\/posts/)
  assert.match(makerPlain.stdout, /skip actions already recorded/)
  data = { ...queue(), items: [], coverage: { members: 8, mappedMembers: 4, private: 'PRIVATE' } }
  for (const format of ['--json', '--agent']) {
    const output = await runCli(home, [...args, format])
    assert.equal(output.code, 0, output.stderr)
    assert.deepEqual(JSON.parse(output.stdout).coverage, { members: 8, mappedMembers: 4 })
    assert.doesNotMatch(output.stdout, /PRIVATE/)
  }
  const mapping = await runCli(home, args)
  assert.match(mapping.stdout, /Peerlist profiles found for 4 of 8 Gold members\./)
  assert.doesNotMatch(mapping.stdout, /Source coverage is partial/)
  data = { ...data, status: 'partial', coverage: { members: 8, mappedMembers: 8 } }
  const sources = await runCli(home, args)
  assert.match(sources.stdout, /Source coverage is partial/)
  assert.doesNotMatch(sources.stdout, /Peerlist profiles found/)
  const largeItems = Array.from({ length: 201 }, (_, index) => indexedItem(index))
  const largeCounts = { all: 201, project: 201, post: 0 }
  data = [
    { ...queue(), items: largeItems.slice(0, 200), counts: largeCounts, nextCursor: 'page_2' },
    { ...queue(), items: largeItems.slice(200), counts: largeCounts, nextCursor: null },
  ]
  const paged = await runCli(home, [...args, '--agent'])
  assert.equal(paged.code, 0, paged.stderr)
  const pagedOutput = JSON.parse(paged.stdout)
  assert.equal(pagedOutput.items.length, 201)
  assert.deepEqual(pagedOutput.counts, largeCounts)
  assert.equal(pagedOutput.nextCursor, null)
  assert.deepEqual(requests.slice(-2).map(request => request.url), [
    '/api/community/peerlist?tier=gold', '/api/community/peerlist?tier=gold&cursor=page_2',
  ])
  const before = requests.length
  for (const invalid of [['peerlist', '--tier', 'silver'], ['peerlist', '--tier'], ['producthunt'], ['peerlist', 'execute']]) {
    const result = await runCli(home, [...invalid, '--json', '--app-url', appUrl])
    assert.equal(result.code, 1)
    assert.equal(JSON.parse(result.stdout).error, 'unsupported_queue')
  }
  assert.equal(requests.length, before)
  const bearer = await runCli(home, [...args, '--agent'], { INDIECORNS_TOKEN: 'PRIVATE_TOKEN_FIXTURE' })
  assert.equal(bearer.code, 1)
  assert.equal(JSON.parse(bearer.stdout).error, 'authorization_required')
  assert.equal(requests.length, before)
  assert.doesNotMatch(bearer.stdout, /PRIVATE_TOKEN_FIXTURE/)
  data = { ...queue(), status: 'membership_required', viewer: { points: 50, tier: 'silver', cli: true, slack: false }, items: [] }
  data.coverage = { members: 8, mappedMembers: 4 }
  const ineligible = await runCli(home, args)
  assert.doesNotMatch(ineligible.stdout, /Peerlist profiles found/)
  const blocked = await runCli(home, [...args, '--agent'])
  assert.equal(blocked.code, 1)
  assert.equal(JSON.parse(blocked.stdout).status, 'membership_required')
  data = { ...queue(), status: 'partial', items: [] }
  const partial = await runCli(home, args)
  assert.equal(partial.code, 0)
  assert.match(partial.stdout, /Source coverage is partial/)
  status = 503
  const unavailable = await runCli(home, [...args, '--json'])
  assert.equal(unavailable.code, 1)
  assert.equal(JSON.parse(unavailable.stdout).error, 'queue_unavailable')
  assert.ok(requests.every(request => request.method === 'GET' && /^\/api\/community\/peerlist\?tier=gold(?:&cursor=page_2)?$/.test(request.url)))
})
