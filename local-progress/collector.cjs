'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {
    ROOT,
    DATA,
    day,
    normalizeWeb,
    normalizeFlyout,
    normalizeApp,
    normalizeEarn,
    normalizeQuest,
    questKind,
    preserveAppQuestChildren,
    saveObservation,
    labelFor
} = require('./model.cjs')
const URLS = {
    web: 'https://rewards.bing.com/api/getuserinfo',
    flyout: 'https://www.bing.com/rewards/panelflyout/getuserinfo?channel=BingFlyout&partnerId=BingRewards',
    // The legacy dashboard API above answers 302 to a login flow since 2026-09-16, even inside a
    // signed-in browser. The /earn page still carries the offer list in its server-rendered payload.
    earn: 'https://rewards.bing.com/earn',
    app: 'https://prod.rewardsplatform.microsoft.com/dapi/me?channel=SAIOS&options=613',
    appAndroid: 'https://prod.rewardsplatform.microsoft.com/dapi/me?channel=SAAndroid&options=613'
}
function allowed(url) {
    const u = new URL(url)
    return (
        u.protocol === 'https:' &&
        !u.username &&
        !u.password &&
        ((u.hostname === 'rewards.bing.com' &&
            (['/api/getuserinfo', '/earn'].includes(u.pathname) ||
                /^\/earn\/quest\/[A-Za-z0-9_-]+$/.test(u.pathname))) ||
            (['www.bing.com', 'cn.bing.com'].includes(u.hostname) &&
                u.pathname === '/rewards/panelflyout/getuserinfo') ||
            (u.hostname === 'prod.rewardsplatform.microsoft.com' &&
                u.pathname === '/dapi/me' &&
                ['SAIOS', 'SAAndroid'].includes(u.searchParams.get('channel'))))
    )
}
function cookieHeader(cookies, url) {
    const u = new URL(url)
    return cookies
        .filter(c => {
            const d = String(c.domain || '').replace(/^\./, '')
            const cp = c.path || '/'
            return (
                d &&
                (u.hostname === d || (String(c.domain).startsWith('.') && u.hostname.endsWith('.' + d))) &&
                (c.expires === -1 || c.expires === undefined || c.expires > Date.now() / 1000) &&
                (u.pathname === cp || u.pathname.startsWith(cp.endsWith('/') ? cp : cp + '/')) &&
                !/[\r\n;]/.test(String(c.name) + String(c.value))
            )
        })
        .map(c => c.name + '=' + c.value)
        .join('; ')
}
async function get(url, cookies, token, locale, fetcher, { parse = 'json', timeout = 12000 } = {}) {
    for (let redirects = 0; redirects < 3; redirects++) {
        if (!allowed(url)) throw new Error('LOGIN_REQUIRED_OR_REDIRECT_BLOCKED')
        const app = new URL(url).hostname === 'prod.rewardsplatform.microsoft.com'
        const headers = {
            Accept: parse === 'text' ? 'text/html,application/xhtml+xml' : 'application/json',
            'Accept-Language': locale.acceptLanguage || locale.language || 'zh-CN'
        }
        if (app) {
            if (!token) throw new Error('APP_TOKEN_UNAVAILABLE')
            headers.Authorization = 'Bearer ' + token
            headers['X-Rewards-Country'] = locale.country || 'CN'
            headers['X-Rewards-Language'] = locale.language || 'zh-CN'
            headers['X-Rewards-ismobile'] = 'true'
        } else headers.Cookie = cookieHeader(cookies, url)
        const r = await fetcher(url, { method: 'GET', headers, redirect: 'manual', timeout })
        if (r.status >= 300 && r.status < 400) {
            const to = r.headers.get('location')
            if (!to) throw new Error('LOGIN_REQUIRED')
            url = new URL(to, url).href
            continue
        }
        if (r.status !== 200)
            throw new Error(r.status === 401 || r.status === 403 ? 'LOGIN_REQUIRED' : `HTTP_${r.status}`)
        const body = await r.text()
        if (body.length > 5 * 1024 * 1024) throw new Error('RESPONSE_TOO_LARGE')
        if (parse === 'text') return body
        try {
            return JSON.parse(body)
        } catch {
            throw new Error('NON_JSON_OR_LOGIN')
        }
    }
    throw new Error('TOO_MANY_REDIRECTS')
}
// The /earn page lists parent quests only as links; their children live on quest pages.
// A quest page that cannot be read leaves the base snapshot untouched: the module's own
// preflight re-reads it and reports the failure there.
async function collectEarnWithQuests(html, cookies, token, locale, fetcher, directory, email) {
    const parsed = normalizeEarn(html, day())
    if (!parsed.quests?.length) return parsed
    const merged = [...parsed.more]
    const quests = []
    for (const quest of parsed.quests) {
        const card = {
            id: quest.id,
            title: quest.title || null,
            titleSource: quest.title ? 'web-index' : null,
            kind: questKind(quest.id),
            source: 'web',
            children: null,
            progress: null
        }
        try {
            const questHtml = await get(
                `https://rewards.bing.com/earn/quest/${quest.id}`,
                cookies,
                token,
                locale,
                fetcher,
                { parse: 'text', timeout: 30000 }
            )
            const normalized = normalizeQuest(questHtml, quest.id)
            card.children = normalized.children.length
            merged.push(...normalized.children)
        } catch {}
        quests.push(card)
    }
    return preserveAppQuestChildren(
        email,
        {
            ...parsed,
            more: [...new Map(merged.map(p => [p.id, p])).values()],
            quests,
            questSource: 'web'
        },
        directory
    )
}
function isTransientNetworkError(e) {
    const name = String(e?.name || '')
    const text = `${name} ${e?.message || ''} ${e?.stack || ''}`
    return (
        name === 'TimeoutError' ||
        name === 'ConnectError' ||
        /timeout|timed out|Failed to connect to the server|ConnectionReset|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(
            text
        )
    )
}
function isNetworkError(e) {
    const name = String(e?.name || '')
    const text = `${name} ${e?.message || ''} ${e?.stack || ''}`
    return (
        name === 'ConnectError' ||
        /Failed to connect to the server|ConnectionReset|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(
            text
        )
    )
}
async function collectAccount(
    { email, cookies = [], token = '', country = 'CN', language = 'zh-CN', acceptLanguage = language },
    { directory = DATA, fetcher, sources = Object.keys(URLS), retryDelayMs = 1500 } = {}
) {
    if (!fetcher) {
        const { Impit } = require('impit')
        const client = new Impit({ browser: 'chrome', timeout: 12000 })
        fetcher = client.fetch.bind(client)
    }
    return Promise.all(
        sources.map(async source => {
            try {
                if (!URLS[source]) throw new Error('UNKNOWN_SOURCE')
                const isEarn = source === 'earn'
                let value
                for (let attempt = 0; attempt < 2; attempt++) {
                    try {
                        value = await get(
                            URLS[source],
                            cookies,
                            token,
                            { country, language, acceptLanguage },
                            fetcher,
                            // The earn page is a full server-rendered document; a cold connection to it
                            // regularly needs well over the JSON endpoints' 12s budget.
                            isEarn ? { parse: 'text', timeout: 30000 } : {}
                        )
                        break
                    } catch (err) {
                        if (attempt === 0 && isTransientNetworkError(err)) {
                            if (retryDelayMs > 0) await new Promise(r => setTimeout(r, retryDelayMs))
                            continue
                        }
                        throw err
                    }
                }
                const parsed = isEarn
                    ? await collectEarnWithQuests(value, cookies, token, { country, language, acceptLanguage }, fetcher, directory, email)
                    : source === 'web'
                      ? normalizeWeb(value, day())
                      : source === 'flyout'
                        ? normalizeFlyout(value)
                        : normalizeApp(value)
                saveObservation(email, source, { ...parsed, requestLanguage: acceptLanguage }, directory)
                return { account: labelFor(email), source, ok: true }
            } catch (e) {
                const known =
                    /^(?:APP_TOKEN_UNAVAILABLE|LOGIN_REQUIRED.*|HTTP_\d+|NON_JSON_OR_LOGIN|TOO_MANY_REDIRECTS|RESPONSE_TOO_LARGE|.*_SCHEMA_OR_LOGIN|UNKNOWN_SOURCE)$/
                // A transport timeout is its own outcome: reporting it as a storage/query failure
                // hides whether the endpoint answered at all.
                const timedOut = e.name === 'TimeoutError' || /timeout|timed out/i.test(e.message)
                return {
                    account: labelFor(email),
                    source,
                    ok: false,
                    code: timedOut
                        ? 'TIMEOUT'
                        : known.test(e.message)
                          ? e.message
                          : isNetworkError(e)
                            ? 'NETWORK_ERROR'
                            : 'QUERY_OR_STORAGE_FAILED'
                }
            }
        })
    )
}
function loadSessions(root = ROOT) {
    let sessionPath = 'sessions'
    // Only the path setting is consumed. Never load .env, account passwords, or upstream runtime.
    try {
        const c = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
        if (typeof c.sessionPath === 'string') sessionPath = c.sessionPath
    } catch {}
    const location = path.resolve(root, sessionPath, 'sessions.db')
    if (!fs.existsSync(location)) return []
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(location, { readOnly: true })
    let rows
    try {
        rows = db.prepare('SELECT email, platform, storage_state, fingerprint FROM sessions ORDER BY platform').all()
    } finally {
        db.close()
    }
    const byEmail = new Map()
    for (const row of rows) {
        try {
            const s = JSON.parse(row.storage_state)
            if (!Array.isArray(s.cookies)) continue
            const prior = byEmail.get(row.email)
            let headers = {}
            try {
                headers = JSON.parse(row.fingerprint || 'null')?.headers || {}
            } catch {}
            const acceptLanguage = Object.entries(headers).find(([key]) => key.toLowerCase() === 'accept-language')?.[1]
            if (!prior || row.platform === 'desktop')
                byEmail.set(row.email, {
                    email: row.email,
                    cookies: s.cookies,
                    acceptLanguage: typeof acceptLanguage === 'string' ? acceptLanguage : 'zh-CN'
                })
        } catch {}
    }
    return [...byEmail.values()]
}
async function refresh(options = {}) {
    let sessions
    try {
        sessions = loadSessions(options.root)
    } catch {
        return [{ ok: false, code: 'SESSION_UNREADABLE' }]
    }
    if (!sessions.length) return [{ ok: false, code: 'NO_SAVED_SESSION' }]
    const results = []
    for (const s of sessions) results.push(...(await collectAccount(s, { ...options, sources: ['web', 'flyout', 'earn'] })))
    return results
}
module.exports = { URLS, allowed, cookieHeader, get, loadSessions, collectAccount, refresh }
