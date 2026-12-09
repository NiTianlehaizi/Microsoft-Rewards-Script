'use strict'
// Read-only diagnostic for the "Windows Rewards App 任务：未查询到" symptom.
//
//   node local-progress/probe-web-session.cjs
//
// Answers two questions without touching any account action:
//   1. what does rewards.bing.com/api/getuserinfo (the source the tool used to trust) do now?
//   2. can the Windows-exclusive offers still be read from the /earn page the dashboard renders?
//
// Prints sanitized URLs, status codes, cookie names/lengths and offer metadata only.
// Never prints cookie values, tokens, account addresses or full response bodies.
const path = require('node:path')
const collector = require('./collector.cjs')
const { ROOT } = require('./model.cjs')

const OFFER = 'WW_Moreactivities_RewardsApp_offer_'
const EARN = 'https://rewards.bing.com/earn'

function sanitize(raw, base) {
    try {
        const u = new URL(raw, base)
        return `${u.protocol}//${u.hostname}${u.pathname}` + (u.search ? '?[query stripped]' : '')
    } catch {
        return '[unparseable]'
    }
}

function storageState(platform) {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(path.join(ROOT, 'sessions', 'sessions.db'), { readOnly: true })
    try {
        const row = db.prepare('SELECT storage_state FROM sessions WHERE platform = ?').get(platform)
        if (!row) return null
        const parsed = JSON.parse(row.storage_state)
        return Array.isArray(parsed.cookies) ? parsed : null
    } finally {
        db.close()
    }
}

async function probeHttp(session) {
    const url = collector.URLS.web
    const { Impit } = require('impit')
    const client = new Impit({ browser: 'chrome', timeout: Number(process.env.PROBE_TIMEOUT_MS || 30000) })
    const started = Date.now()
    let r
    try {
        r = await client.fetch(url, {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                'Accept-Language': session.acceptLanguage || 'zh-CN',
                Cookie: collector.cookieHeader(session.cookies, url)
            },
            redirect: 'manual'
        })
    } catch (e) {
        console.log(`[http] ${sanitize(url)} -> TRANSPORT_FAILED after ${Date.now() - started}ms ${e.name}: ${e.message}`)
        return
    }
    const location = r.headers.get('location')
    console.log(
        `[http] ${sanitize(url)} -> status=${r.status} ms=${Date.now() - started}${location ? ' location=' + sanitize(location, url) : ''}`
    )
    if (location && !collector.allowed(new URL(location, url).href))
        console.log('       redirect target is outside the allowlist, so collector.cjs reports LOGIN_REQUIRED_OR_REDIRECT_BLOCKED')
}

// The /earn payload is Next.js flight data: JSON with escaped quotes.
function parseOffers(html) {
    const found = new Map()
    let index = html.indexOf(OFFER)
    while (index !== -1) {
        const id = html.slice(index, index + OFFER.length + 12).split(/[^A-Za-z0-9_]/)[0]
        if (!found.has(id)) {
            const window = html.slice(Math.max(0, index - 800), index + 400)
            const last = pattern => [...window.matchAll(pattern)].at(-1)?.[1] ?? null
            found.set(id, {
                id,
                title: last(/\\"title\\":\\"([^\\"]*)\\"/g),
                points: last(/\\"points\\":(\d+)/g),
                isCompleted: last(/\\"isCompleted\\":(true|false)/g),
                isLocked: last(/\\"isLocked\\":(true|false)/g)
            })
        }
        index = html.indexOf(OFFER, index + 1)
    }
    return [...found.values()]
}

async function probeBrowser(session) {
    const patchright = require('patchright')
    const browser = await patchright.chromium.launch({ headless: true })
    const context = await browser.newContext({ storageState: { cookies: session.cookies, origins: [] } })
    try {
        const page = await context.newPage()
        await page.goto(EARN, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {})
        await page.waitForTimeout(3000)
        console.log(`[browser] ${EARN} -> final=${sanitize(page.url())}`)
        const offers = parseOffers(await page.content())
        console.log(`[browser] Windows-exclusive offers in the /earn payload: ${offers.length}`)
        for (const o of offers)
            console.log(`          ${o.id} points=${o.points} completed=${o.isCompleted} locked=${o.isLocked} title=${o.title}`)
        const legacy = await page.goto(collector.URLS.web, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null)
        console.log(`[browser] direct open of ${sanitize(collector.URLS.web)} -> status=${legacy ? legacy.status() : 'none'} final=${sanitize(page.url())}`)
    } finally {
        await context.close().catch(() => {})
        await browser.close().catch(() => {})
    }
}

async function main() {
    const sessions = collector.loadSessions()
    if (!sessions.length) {
        console.log('NO_SAVED_SESSION: nothing to probe')
        return
    }
    const session = sessions[0]
    const names = collector
        .cookieHeader(session.cookies, collector.URLS.web)
        .split('; ')
        .map(pair => `${pair.split('=')[0]}(${pair.split('=').slice(1).join('=').length || 'EMPTY'})`)
        .join(' ')
    console.log(`sessions=${sessions.length} cookies=${session.cookies.length}`)
    console.log(`cookie names sent to rewards.bing.com: ${names}`)
    await probeHttp(session)
    if (process.env.PROBE_SKIP_BROWSER !== '1') await probeBrowser(session)
}

main().catch(e => console.log(`PROBE_FAILED ${e.name}: ${e.message}`))
