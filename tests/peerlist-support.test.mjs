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
    response.end(JSON.stringify(data))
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
  assert.ok(requests.every(request => request.method === 'GET' && request.url === '/api/community/peerlist?tier=gold'))
})
