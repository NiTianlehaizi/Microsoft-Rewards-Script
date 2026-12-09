'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const ROOT = path.resolve(__dirname, '..')
const DATA = path.join(__dirname, 'data')
const day = (d = new Date()) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const num = v =>
    (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) &&
    Number.isFinite(Number(v)) &&
    Number(v) >= 0
        ? Number(v)
        : null
const bool = v =>
    v === true || v === 'True' || v === 'true' ? true : v === false || v === 'False' || v === 'false' ? false : null
const str = v => (typeof v === 'string' ? v.slice(0, 250) : '')
const idFor = email => crypto.createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 20)
const labelFor = email => email.split('@')[0].slice(0, 2) + '***@' + (email.split('@')[1] || 'unknown')
const arr = v => (Array.isArray(v) ? v : [])
function validDate(date) {
    return (
        /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        !Number.isNaN(Date.parse(date)) &&
        new Date(date).toISOString().slice(0, 10) === date
    )
}
function quota(items) {
    if (!Array.isArray(items) || !items.length) return null
    const values = items.map(p => ({
        current: num(p.pointProgress ?? p.attributes?.progress),
        max: num(p.pointProgressMax ?? p.attributes?.max)
    }))
    if (values.some(v => v.current === null || v.max === null)) return null
    return values.reduce((s, v) => ({ current: s.current + v.current, max: s.max + v.max }), { current: 0, max: 0 })
}
function offer(p) {
    const a = p.attributes || {}
    return {
        id: str(p.offerId || a.offerid || p.name),
        kind: str(p.promotionType || a.type),
        title: str(p.title || a.title || p.name),
        current: num(p.pointProgress ?? a.pointprogress ?? a.progress),
        max: num(p.pointProgressMax ?? a.pointmax ?? a.max),
        complete: bool(p.complete ?? a.complete),
        locked: p.exclusiveLockedFeatureStatus === 'locked' || bool(p.isLocked) === true
    }
}
function normalizeWeb(data, date) {
    const d = data?.dashboard
    if (!d?.userStatus || num(d.userStatus.availablePoints) === null) throw new Error('WEB_SCHEMA_OR_LOGIN')
    const c = d.userStatus.counters || {}
    const [y, m, n] = date.split('-')
    const daily = arr(d.dailySetPromotions?.[`${m}/${n}/${y}`] ?? d.dailySetPromotions?.[date]).map(offer)
    const more = [...arr(d.morePromotions), ...arr(d.morePromotionsWithoutPromotionalItems)]
        .map(offer)
        .filter(p => p.max > 0)
    const week = arr(data.status?.pointsSummary)
    const weekday = validDate(date) ? new Date(`${date}T12:00:00`).getDay() : -1
    const todayRecords = week.filter(p => p.dayOfWeek === weekday)
    const todayPoints = todayRecords.length === 1 ? num(todayRecords[0].pointsEarned) : null
    return {
        balance: num(d.userStatus.availablePoints),
        todayPoints,
        search: quota(c.pcSearch),
        mobile: quota(c.mobileSearch),
        webDaily: quota(c.dailyPoint),
        daily,
        more: [...new Map(more.map(p => [p.id, p])).values()],
        streakDays: num(d.streakPromotion?.attributes?.activity_progress)
    }
}
// The /earn page is a Next.js app: its offers arrive inside the RSC flight payload, which ships as
// JS string literals (self.__next_f.push([1,"<escaped json>"])) rather than a JSON response.
function flightPayloads(html) {
    const marker = 'self.__next_f.push([1,"'
    const payloads = []
    let cursor = 0
    while (true) {
        const at = html.indexOf(marker, cursor)
        if (at === -1) break
        const start = at + marker.length
        const scriptEnd = html.indexOf('</script>', start)
        if (scriptEnd === -1) break
        let raw = html.slice(start, scriptEnd)
        const close = raw.lastIndexOf('"])')
        if (close !== -1) raw = raw.slice(0, close)
        try {
            payloads.push(JSON.parse('"' + raw + '"'))
        } catch {
            // A payload we cannot unescape is skipped; the caller reports a schema error if nothing parses.
        }
        cursor = scriptEnd + 1
    }
    return payloads
}
// Bracket matching rather than JSON.parse of the whole row: flight rows carry ids and module
// references around the JSON, and the array we want is the only reliable anchor.
function jsonArrayAt(text, key) {
    const at = text.indexOf('"' + key + '":[')
    if (at === -1) return null
    const start = text.indexOf('[', at)
    let depth = 0,
        inString = false,
        escaped = false
    for (let i = start; i < text.length; i++) {
        const ch = text[i]
        if (inString) {
            if (escaped) escaped = false
            else if (ch === '\\') escaped = true
            else if (ch === '"') inString = false
            continue
        }
        if (ch === '"') inString = true
        else if (ch === '[' || ch === '{') depth++
        else if (ch === ']' || ch === '}') {
            depth--
            if (depth === 0) return text.slice(start, i + 1)
        }
    }
    return null
}
function normalizeEarn(html, date) {
    if (typeof html !== 'string') throw new Error('EARN_SCHEMA_OR_LOGIN')
    const quests = questAnchors(html)
    const cards = []
    let activityArraysRead=0,activityParseError=false
    for (const payload of flightPayloads(html)) {
        const raw = jsonArrayAt(payload, 'activityCards')
        if (!raw) continue
        try {
            const parsed = JSON.parse(raw)
            if (Array.isArray(parsed)){cards.push(...parsed);activityArraysRead++}
        } catch {activityParseError=true}
    }
    // A quest-only day (2026-09-27: daily RewardsApp offers retired, weekly punch card remains)
    // still carries a usable /earn page even when activityCards holds no offer rows.
    if (!cards.length && !quests.length) throw new Error('EARN_SCHEMA_OR_LOGIN')
    const dailyCards = flightPayloads(html).flatMap(p => objectsWithKey(p, 'offerId'))
        .filter(p => /^Gamification_DailySet_/.test(p.offerId || ''))
    const items = [...cards, ...dailyCards]
        .map(card => {
            const id = str(card.offerId || card.name)
            const points = num(card.points)
            const complete = bool(card.isCompleted)
            return {
                id,
                kind: 'urlreward',
                title: str(card.title || card.name),
                // The page reports the reward and whether it is done, not a partial progress value.
                current: complete === null || points === null ? null : complete ? points : 0,
                max: points,
                complete,
                locked: bool(card.isLocked) === true || str(card.unlockCriteria) === 'rewardsApp'
            }
        })
        .filter(p => p.id && p.max > 0)
    // The page shows the same catalog the retired dashboard API used, so keep the date guard:
    // a card id carrying another day must not be counted as today's work.
    const stamped = id => id.match(/_(\d{8})(?:_|$)/)?.[1] || null
    const stamp = date.replaceAll('-', '')
    const byId = new Map()
    for(const p of items.filter(p => !stamped(p.id) || stamped(p.id) === stamp)) {
        const prior=byId.get(p.id)
        byId.set(p.id, prior && prior.complete!==p.complete ? {...p,complete:null,current:null,readError:'OFFICIAL_STATE_CONFLICT'} : p)
    }
    const all=[...byId.values()], daily=all.filter(p=>/^Gamification_DailySet_/.test(p.id))
    return {
        daily,
        dailyReadStatus: daily.length ? 'fresh' : 'unavailable',
        moreReadStatus: cards.length ? 'fresh' : 'unavailable',
        moreCatalogComplete: activityArraysRead>0 && !activityParseError && daily.length>0 && cards.every(p=>typeof p.isCompleted==='boolean' && num(p.points)!==null),
        more: all.filter(p=>!/^Gamification_DailySet_/.test(p.id)),
        quests
    }
}
// Parent quests (punch cards) are listed on /earn only as links to their quest pages;
// their children live on those pages, not in activityCards.
function questAnchors(html) {
    const quests = new Map()
    for (const payload of flightPayloads(html)) {
        for (const match of payload.matchAll(/\/earn\/quest\/([A-Za-z0-9_-]+)/g)) {
            const id = match[1]
            const lowered = id.toLowerCase()
            if (lowered.includes('pcchild')) continue
            if (quests.has(id)) continue
            const region = payload.slice(match.index, match.index + 3000)
            const title =
                region.match(/"alt":"((?:[^"\\]|\\.)*)"/)?.[1] ??
                region.match(/"title":"((?:[^"\\]|\\.)*)"/)?.[1] ??
                ''
            quests.set(id, { id, title: str(title) })
        }
    }
    return [...quests.values()]
}
// Objects inside the flight payload that carry a given key; bracket-matched like jsonArrayAt but
// starting from each key occurrence, mirroring what the page's own client hydration reads.
function objectsWithKey(text, key) {
    const out = []
    let cursor = 0
    while (cursor < text.length) {
        const at = text.indexOf('"' + key + '":', cursor)
        if (at === -1) break
        cursor = at + key.length + 2
        let start = text.lastIndexOf('{', at)
        let extracted = false
        while (start !== -1) {
            let depth = 0, end = -1, inString = false, escaped = false
            for (let j = start; j < text.length; j++) {
                const ch = text[j]
                if (escaped) { escaped = false; continue }
                if (inString && ch === '\\') { escaped = true; continue }
                if (ch === '"') { inString = !inString; continue }
                if (inString) continue
                if (ch === '{') depth++
                else if (ch === '}') { depth--; if (depth === 0) { end = j; break } }
            }
            if (end >= at) {
                try {
                    const parsed = JSON.parse(text.slice(start, end + 1).replace(/"\$undefined"/g, 'null'))
                    if (Object.prototype.hasOwnProperty.call(parsed, key)) {
                        out.push(parsed)
                        cursor = Math.max(cursor, end + 1)
                        extracted = true
                        break
                    }
                } catch {}
            }
            start = text.lastIndexOf('{', start - 1)
        }
    }
    return out
}
const isQuestChildId = id => typeof id === 'string' && id.includes('_pcchild') && id.includes('punchcard')
const isQuestChild = item => !!item && !!item.id && (!!item.questId || isQuestChildId(item.id))
// Punch cards observed on this account come in two shapes: the Rewards-App weekly card
// (…_pcparent_RewardsApp_weekly_Exclusive_<week>_<year>_punchcard) and campaign cards such as the
// October monthly card (ENWW_pcparent_FY27_BingMonthlyPC_Oct_punchcard, shown in the App as
// "十月必看五大亮点…"). Both are read, clicked and reported the same way; only the weekly card has
// a Sunday→Saturday unlock schedule.
const questKind = id => (/RewardsApp_weekly|weekly_Exclusive/i.test(String(id || '')) ? 'weekly' : 'other')
const questTail = id => String(id || '').replace(/^.*?_pcparent\d*_/i, '')
const derivedQuestId = id =>
    String(id || '')
        .replace(/^.*?_pcchild\d*_[a-z0-9]+_/i, '')
        .replace(/^[A-Za-z]+_/, '')
// Child ids repeat their parent's tail with a weekday (and the pcchild marker) inserted:
// WW_pcchild4_urlreward_Tuesday_RewardsApp_weekly_Exclusive_Octw1_2026_punchcard belongs to
// WW_pcparent_RewardsApp_weekly_Exclusive_Octw1_2026_punchcard. Newer observations carry an
// explicit questId; this fallback keeps older snapshots readable.
function questIdForChild(id, quests = []) {
    if (!isQuestChildId(id)) return null
    const stripped = String(id).replace(/^.*?_pcchild\d*_[a-z0-9]+_/i, '')
    const candidates = [stripped, stripped.replace(/^[A-Za-z]+_/, '')]
    for (const quest of arr(quests)) {
        const qid = str(quest?.id || quest)
        if (!qid) continue
        const tail = questTail(qid)
        if (candidates.some(c => c && (tail === c || tail.endsWith(c) || qid.endsWith(c)))) return qid
    }
    return null
}
// Children worth clicking: the official background target (a bing search anchor). Install-type
// children open the app store and stay manual.
function questClickable(p) {
    if (p?.manualReason || (p?.kind && p.kind !== 'urlreward')) return false
    return require('./quest-policy.cjs').supportedTarget(p?.href || '')
}
function safeManualUrl(p) {
    const raw = str(p?.href)
    if (raw) {
        try {
            const u = new URL(raw)
            const host = u.hostname.toLowerCase()
            if (
                u.protocol === 'https:' &&
                !u.username &&
                !u.password &&
                (host === 'bing.com' ||
                    host.endsWith('.bing.com') ||
                    host === 'microsoft.com' ||
                    host.endsWith('.microsoft.com'))
            )
                return u.href
        } catch {}
    }
    const qid = str(p?.questId)
    if (qid && /^[A-Za-z0-9_-]+$/.test(qid)) return `https://rewards.bing.com/earn/quest/${qid}`
    return null
}
const terminalLink = (url, label, color) => (color ? `\x1b]8;;${url}\x1b\\${label}\x1b]8;;\x1b\\` : label)
const questLabel = q => (q?.kind === 'weekly' ? '每周任务' : str(q?.title || q?.id || '未命名任务卡'))
// One entry per punch card actually observed: declared parents first (the /earn page lists them
// before their children are read), then any card whose children arrived without a parent.
function questGroups(items, declared = [], fallbackSource = null) {
    const index = new Map()
    const add = (id, extra = {}) => {
        const key = str(id)
        if (!key) return null
        if (!index.has(key))
            index.set(key, {
                id: key,
                title: null,
                titleSource: null,
                kind: questKind(key),
                source: fallbackSource,
                progress: null,
                progressSource: null,
                progressBaseline: null,
                declaredChildren: null,
                children: [],
                ...extra
            })
        return index.get(key)
    }
    for (const quest of arr(declared)) {
        if (!quest || (!quest.id && typeof quest !== 'string')) continue
        const id = str(quest.id || quest)
        add(id, {
            title: quest.title ? str(quest.title) : null,
            titleSource: quest.titleSource || (quest.title ? 'web-index' : null),
            kind: quest.kind || questKind(id),
            source: quest.source || fallbackSource,
            progress: quest.progress ?? null,
            progressSource: quest.progressSource ?? null,
            progressBaseline: quest.progressBaseline ?? null,
            readStatus: quest.readStatus ?? null,
            readError: quest.readError ?? null,
            observedAt: quest.observedAt ?? null,
            lastAttemptAt: quest.lastAttemptAt ?? null,
            declaredChildren: num(quest.children)
        })
    }
    for (const item of arr(items)) {
        if (!isQuestChild(item)) continue
        if (item.questId) add(item.questId, {})
        const owner =
            (item.questId && index.has(item.questId) && item.questId) ||
            questIdForChild(item.id, [...index.values()]) ||
            derivedQuestId(item.id)
        const entry = add(owner, {})
        if (entry) entry.children.push(item)
    }
    return [...index.values()]
}
// 「今日可做 x/y」：x = 今天实际完成的项数（当前完成数 − 当天基线），y = x + 现在还能做的项数。
// 不再按「今天星期几」推断：站点允许补做错过的日期项，也可能延后放飞（2026-10-13 实测：周一那项
// 到周二才可做，当天连做周一+周二两项，完成数 2/8 → 4/8，而星期名口径只会数出 1 项）。
// 基线由应用侧首次读到完成数时播种（windows-rewards/cli.cjs 的 cardSnapshot），必须自身可信：
// 0 ≤ baseline ≤ max，历史上解析出错留下的坏基线（如 505/5）不参与计算。
function todayCardProgress(quest) {
    const children = arr(quest?.children)
    const unlockedNow = children.filter(p => p.complete !== true && p.locked !== true && !p.deferred)
    const current = num(quest?.progress?.current)
    const rawBaseline = num(quest?.progressBaseline?.current)
    const baselineMax = num(quest?.progressBaseline?.max)
    const baseline =
        rawBaseline !== null && baselineMax !== null && baselineMax > 0 && rawBaseline <= baselineMax ? rawBaseline : null
    const done = baseline !== null && current !== null ? Math.max(0, current - baseline) : 0
    return { done, unlocked: done + unlockedNow.length, basis: baseline !== null ? 'baseline' : 'no-baseline' }
}
// Completion comes from the App's own "N/M 任务" text once any child has finished (finished
// children leave the card), so the visible child list alone must never be reported as the
// completion count.
function questStats(quest, date = null) {
    const progress =
        quest.progress && num(quest.progress.current) !== null && num(quest.progress.max) !== null
            ? { current: Number(quest.progress.current), max: Number(quest.progress.max) }
            : null
    const unlocked = quest.children.filter(p => p.complete !== true && p.locked !== true)
    const declared = num(quest.declaredChildren)
    return {
        progress,
        counted: !!progress,
        total: progress ? progress.max : quest.children.length || declared,
        done: progress ? progress.current : quest.children.filter(p => p.complete === true).length,
        unlocked,
        locked: quest.children.filter(p => p.complete !== true && p.locked === true),
        pending: unlocked.filter(questClickable),
        manual: unlocked.filter(p => !questClickable(p) && !p.deferred),
        deferred: unlocked.filter(p => p.deferred),
        today: todayCardProgress(quest, date)
    }
}
function normalizeQuest(html, questId = null) {
    const children = []
    const seen = new Set()
    for (const payload of flightPayloads(html)) {
        for (const card of objectsWithKey(payload, 'offerId')) {
            const id = str(card.offerId || card.name)
            // A child on a known quest page carries an explicit parent relationship. Do not
            // require Microsoft's historic pcchild/punchcard naming for newer campaigns.
            if ((!isQuestChildId(id) && !(questId && id && ('isLocked' in card || 'isCompleted' in card) && card.href)) || seen.has(id) || id === questId) continue
            seen.add(id)
            const label = str(card.ariaLabel)
            children.push({
                id,
                questId: questId ? str(questId) : null,
                kind: str(card.activityType || card.kind || 'urlreward'),
                // The aria label is "context, title"; the tail is what the app shows as the task name.
                title: label.includes(',') ? label.slice(label.indexOf(',') + 1).trim() : label,
                href: str(card.href),
                current: null,
                max: null,
                complete: bool(card.isCompleted),
                locked: bool(card.isDisabled) === true ? true : bool(card.isLocked)
            })
        }
    }
    return { children }
}
// The App shows the completion count as "N/M 个任务" on the card and on the card's own page, but
// adjacent badges (the card's points, e.g. "50") can end up glued to it in innerText, which parses
// as "505/5 个任务". A punch card can never be more complete than its total, so trim leading digits
// until the numerator is plausible and only accept 0 < current ≤ max.
function questProgressFromText(text) {
    const matches = [...String(text || '').matchAll(/(\d+)\s*\/\s*(\d+)\s*(?:个?\s*任务|tasks?)/gi)]
    for (const match of matches) {
        let current = match[1]
        const max = Number(match[2])
        while (current.length > 1 && Number(current) > max) current = current.slice(1)
        if (Number.isFinite(max) && max > 0 && Number(current) <= max) return { current: Number(current), max }
    }
    return null
}
// The App's own task list renders one card per punch card, carrying the card name and its
// "N/M 任务" text. That text survives completed children leaving the card, which is exactly why it
// is the completion count this tool reports. Match each declared card to its element; an element
// without a progress text is not a card and is ignored.
function appQuestCardInfo(cards, declared = []) {
    const elements = arr(cards).filter(c => c.visible !== false)
    const readCard = element => {
        // A card anchor's innerText arrives as one multi-line blob: name, "N/M 任务", expiry date.
        const lines = [element.ariaLabel, ...arr(element.titles)]
            .flatMap(value => String(value || '').split(/\r?\n/))
            .map(value => value.trim())
            .filter(Boolean)
        const progress = questProgressFromText(lines.join('\n'))
        const title =
            lines.find(
                line =>
                    !/(\d+)\s*\/\s*(\d+)\s*个?\s*任务/.test(line) &&
                    !/到期日期|expires?|^\+?\d+$|^\d+\s*分$|已完成|待解锁|锁定/i.test(line)
            ) || null
        return {
            title: title ? str(title) : null,
            progress
        }
    }
    const out = []
    const used = new Set()
    const wanted = arr(declared).filter(q => q && q.id)
    for (const quest of wanted) {
        const id = str(quest.id)
        let element = elements.find(
            c =>
                !used.has(c) &&
                ((c.destination && String(c.destination).endsWith(`/earn/quest/${id}`)) ||
                    arr(c.ids).some(value => String(value).includes(id)))
        )
        if (!element) {
            const names = [quest.title, quest.appTitle].filter(Boolean).map(String)
            if (names.length) {
                const matches = elements.filter(
                    c =>
                        !used.has(c) &&
                        names.some(
                            name =>
                                String(c.ariaLabel || '').includes(name) ||
                                arr(c.titles).some(value => String(value || '').includes(name))
                        )
                )
                if (matches.length === 1) {
                    const candidate = matches[0]
                    const owners = wanted.filter(q => [q.title, q.appTitle].filter(Boolean).some(name =>
                        String(candidate.ariaLabel || '').includes(name) || arr(candidate.titles).some(t => String(t || '').includes(name))))
                    if (owners.length === 1) element = candidate
                }
            }
        }
        // A remaining unknown App-only card must never be assigned another card's ID.
        if (!element) continue
        used.add(element)
        out.push({ id, ...readCard(element) })
    }
    return out
}
const PARTNERS = {
    bing: '必应搜索连续打卡',
    dset: '每日连续打卡活动',
    edge: 'Edge 浏览连续打卡',
    sapphire: '必应应用签到',
    ntp: 'MSN 连续打卡',
    outlook: 'Outlook 连续打卡',
    visualsearch: '视觉搜索连续打卡'
}
function normalizeFlyout(data) {
    if (data?.isError || !data?.userInfo?.isRewardsUser || !data?.flyoutResult)
        throw new Error('FLYOUT_SCHEMA_OR_LOGIN')
    const d = data.flyoutResult
    const a = d.dailyCheckInPromotion?.attributes || {}
    const streaks = Object.entries(PARTNERS)
        .filter(([k]) => bool(a[`partner_${k}_streakEnabled`]) === true)
        .map(([k, title]) => ({
            id: k,
            title,
            current: num(a[`partner_${k}_currentStep`]),
            max: num(a[`partner_${k}_totalSteps`]),
            complete: bool(a[`partner_${k}_completed`]),
            activityCurrent: num(a[`partner_${k}_titleArg0`]),
            activityMax: num(a[`partner_${k}_titleArg1`])
        }))
    return {
        balance: num(d.userStatus?.availablePoints ?? data.userInfo.balance),
        // Official "earned today". The retired dashboard API used to report this through
        // status.pointsSummary; the flyout's level-info card carries the same figure.
        todayPoints: num(d.levelInfoPromotion?.attributes?.todays_points),
        search: quota(d.userStatus?.counters?.PCSearch),
        mobile: quota(d.userStatus?.counters?.MobileSearch),
        streakDays: num(a.streakCounter),
        puzzle: { current: num(a.activityProgress), max: num(a.activity_max) },
        streaks
    }
}
function normalizeApp(data) {
    if (!data?.response || !Array.isArray(data.response.promotions)) throw new Error('APP_SCHEMA_OR_LOGIN')
    const promos = data.response.promotions
    const r = promos.find(p => p.attributes?.type === 'msnreadearn')
    const reading = r
        ? {
              current: num(r.attributes.pointprogress),
              max: num(r.attributes.pointmax),
              complete: bool(r.attributes.complete)
          }
        : null
    // Preserve the App channel separately: generic progress/max may represent days, not points.
    const activities = promos
        .filter(
            p =>
                ['sapphire', 'urlreward', 'dailyset', 'search', 'checkin'].includes(p.attributes?.type) &&
                p.attributes?.offerid &&
                bool(p.attributes.hidden) !== true
        )
        .map(offer)
    const checkIn = {...require('./checkin-state.cjs').resolveCheckInState(promos, 'CN'), evidenceScope:'app-checkin-only'}
    return { balance: num(data.response.balance), reading, activities, checkIn }
}
function saveObservation(email, source, value, directory = DATA, at = new Date()) {
    const date = day(at),
        id = idFor(email)
    fs.mkdirSync(directory, { recursive: true })
    const dest = path.join(directory, `${date}-${id}-${source}.json`)
    const temporary = dest + `.${process.pid}.tmp`
    fs.writeFileSync(
        temporary,
        JSON.stringify({
            schemaVersion: 1,
            date,
            id,
            label: labelFor(email),
            source,
            observedAt: at.toISOString(),
            value
        }),
        { mode: 0o600 }
    )
    fs.renameSync(temporary, dest)
}
// Punch cards a snapshot declares (the App and the /earn index both list parents; children come
// separately). The legacy single `quest` block still counts as a declaration.
function declaredQuests(value) {
    const out = arr(value?.quests)
        .filter(q => q && q.id)
        .map(q => ({ ...q, id: str(q.id) }))
    if (value?.quest?.id && !out.some(q => q.id === str(value.quest.id)))
        out.unshift({
            id: str(value.quest.id),
            title: value.quest.title ?? null,
            kind: questKind(value.quest.id),
            source: value.questSource ?? null,
            progress: value.quest.progress ?? null,
            children: arr(value.quest.children).length
        })
    return out
}
// Web quest reads cannot see the App's own unlock schedule or completions (2026-09-27 probe: the
// web page reported every child locked while the App had today's child unlocked). An app-side
// observation therefore stays authoritative for the cards the App actually read, while cards the
// App never read keep the newer web reading — every card is merged on its own, never as a batch.
function mergeAppQuestState(previous, value) {
    value = { ...value, catalog: previous?.catalog ?? value.catalog, windowsRun: previous?.windowsRun ?? value.windowsRun }
    const prior = declaredQuests(previous)
    if (!prior.length) return value
    // A card counts as app-observed when the App recorded it (source 'app'), when the snapshot is a
    // legacy single-card app write, or when it is the `quest` block of an app-side snapshot.
    const legacySingle = prior.length === 1 && previous?.questSource === 'app'
    const observed = new Set(
        prior
            .filter(
                q =>
                    q.source === 'app' ||
                    legacySingle ||
                    (previous?.questSource === 'app' && str(previous?.quest?.id) === q.id)
            )
            .map(q => q.id)
    )
    if (!observed.size) return { ...value, quests: declaredQuests(value).map(q => {
        const before=prior.find(p=>p.id===q.id)
        return before?.readStatus==='failed' ? {...q,readStatus:'failed',readError:before.readError,lastAttemptAt:before.lastAttemptAt} : q
    }) }
    const appChildren = arr(previous?.more).filter(isQuestChild)
    const quests = declaredQuests(value)
    const known = new Set(quests.map(q => q.id))
    for (const q of prior) {
        if (!observed.has(q.id) || known.has(q.id)) continue
        quests.push(q)
        known.add(q.id)
    }
    const merged = quests.map(q => {
        if (!observed.has(q.id)) return q
        const before = prior.find(p => p.id === q.id)
        const progress = q.progress ?? before?.progress ?? null
        // 应用内卡名（如“十月必看五大亮点…”）比 web 索引名（“日常任务”）更有辨识度：web 刷新把
        // 标题刷回来时，保留上一次应用侧读到的名字。
        const keepAppTitle = q.titleSource !== 'app' && before?.titleSource === 'app' && before?.title
        return {
            ...q,
            title: keepAppTitle ? before.title : q.title,
            titleSource: keepAppTitle ? 'app' : q.titleSource,
            source: 'app',
            progress,
            progressSource: q.progress ? q.progressSource || 'app' : progress ? 'app-stale' : null,
            // 当日基线与完成数一样不能被 web 刷新抹掉，否则「今日可做 x/y」会退化成 0/0。
            progressBaseline: q.progressBaseline ?? before?.progressBaseline ?? null,
            readStatus: before?.readStatus || 'stale',
            readError: before?.readError ?? null,
            observedAt: before?.observedAt ?? null,
            lastAttemptAt: before?.lastAttemptAt ?? null,
            children: num(q.children) !== null ? q.children : (before?.children ?? null)
        }
    })
    const ownerOf = p => p.questId || questIdForChild(p.id, prior)
    const kept = arr(value?.more).filter(p => {
        if (!isQuestChild(p)) return true
        const owner = ownerOf(p)
        return !(owner && observed.has(owner))
    })
    const restored = appChildren.filter(p => {
        const owner = ownerOf(p)
        return owner ? observed.has(owner) : true
    })
    const weekly = merged.find(q => (q.kind || questKind(q.id)) === 'weekly') || merged[0] || null
    const out = {
        ...value,
        quests: merged,
        more: [...new Map([...kept, ...restored].map(p => [p.id, p])).values()],
        questSource: weekly?.source || value?.questSource || null
    }
    out.catalog = previous.catalog ?? value.catalog
    out.windowsRun = previous.windowsRun ?? value.windowsRun
    if (weekly && str(value?.quest?.id) === weekly.id)
        out.quest = {
            ...value.quest,
            children: restored.filter(p => ownerOf(p) === weekly.id),
            progress: weekly.progress ?? value.quest.progress ?? null
        }
    return out
}
// 读取当天已保存的某个来源快照（脱敏文件），供跨进程复用应用侧观测：新进程启动时不能只拿
// web 预览，否则应用侧完成数与「当天第一次读数」基线会被重新播种。
function readObservation(email, source, directory = DATA, at = new Date()) {
    try {
        const file = path.join(directory, `${day(at)}-${idFor(email)}-${source}.json`)
        return JSON.parse(fs.readFileSync(file, 'utf8'))?.value ?? null
    } catch {
        return null
    }
}
function preserveAppQuestChildren(email, value, directory = DATA, at = new Date()) {
    // An app-side write is already the newest authority; only web refreshes need to defer
    // to an earlier app-side read of the same day.
    if (value?.questSource === 'app') return value
    try {
        const previous = readObservation(email, 'earn', directory, at)
        if (previous?.questSource !== 'app' && !arr(previous?.quests).some(q => q?.source === 'app') && !previous?.windowsRun && !previous?.catalog) return value
        return mergeAppQuestState(previous, value)
    } catch {
        return value
    }
}
function parseLogs(text) {
    const accounts = new Map(),
        users = new Map(),
        seen = new Set()
    const get = email => {
        const id = idFor(email)
        if (!accounts.has(id))
            accounts.set(id, {
                id,
                label: labelFor(email),
                balance: null,
                firstBalance: null,
                balanceAt: null,
                search: null,
                mobile: null,
                reading: { confirmedArticles: 0, observedPoints: 0, state: 'unknown' },
                dailyState: 'unknown',
                lastEventAt: null,
                errors: 0,
                runs: 0
            })
        return accounts.get(id)
    }
    for (const raw of text.split(/\r?\n/)) {
        // Persisted logs have an extra local or ISO timestamp before the logger envelope.
        const line = raw.replace(/\x1b\[[0-9;]*m/g, '')
        const e = line.match(
            /^(?:(\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?) )?\[([^\]]+)\] \[([^\]]+)\] \[(INFO|WARN|ERROR|DEBUG)\] (MAIN|MOBILE|DESKTOP) \[([^\]]+)\] (.*)$/
        )
        if (!e || seen.has(line)) continue
        seen.add(line)
        const [, prefix, stamp, user, level, platform, title, msg] = e
        const at = prefix || stamp
        let email = msg.match(/(?:开始处理账户: |账户完成: |账户=)([^\s|]+@[^\s|]+)/)?.[1]
        if (title === 'ACCOUNT-START' && email) {
            const s = users.get(user) || new Set()
            s.add(email)
            users.set(user, s)
        }
        const mapped = users.get(user)
        email ||= mapped?.size === 1 ? [...mapped][0] : null
        if (!email || user === 'MAIN') continue
        const a = get(email)
        a.lastEventAt = at
        if (title === 'ACCOUNT-START') a.runs++
        if (level === 'ERROR') a.errors++
        // Global RUN-END totals can be zero after login failures; never treat as account balance.
        if (level !== 'ERROR' && title !== 'RUN-END') {
            const b = msg.match(/(?:currentBalance|当前余额|现余额)=(\d+)(?:\s|$)/)
            if (b) {
                a.balance = Number(b[1])
                a.firstBalance ??= a.balance
                a.balanceAt = at
            }
        }
        if (title === 'SEARCH-MANAGER') {
            for (const [word, key] of [
                ['移动端', 'mobile'],
                ['桌面端', 'search']
            ]) {
                const q = msg.match(new RegExp(word + ': (?:skip|run) \\((?:(?:complete|disabled), )?(\\d+)/(\\d+)'))
                if (q) a[key] = { current: Number(q[1]), max: Number(q[2]), observedAt: at, source: 'log-quota' }
            }
        }
        if (title === 'SEARCH-BING') {
            const q = a[platform === 'MOBILE' ? 'mobile' : 'search']
            const r = msg.match(/(?:^| \| )remaining=(\d+)/)
            if (q && r && Number(r[1]) <= q.max) {
                q.current = q.max - Number(r[1])
                q.observedAt = at
            }
        }
        if (title === 'READ-TO-EARN') {
            if (/^已阅读第 \d+\/\d+ 篇文章/.test(msg) && level === 'INFO') {
                a.reading.confirmedArticles++
                a.reading.observedPoints += Number(msg.match(/pointsGained=(\d+)/)?.[1] || 0)
            }
            if (msg.startsWith('未获得积分，停止')) a.reading.state = 'stopped-no-points'
            else if (msg.startsWith('开始')) a.reading.state = 'started'
            else if (msg.includes('跳过')) a.reading.state = 'unavailable'
        }
        if (title === 'DAILY-SET') {
            if (msg.includes('所有') && msg.includes('已完成')) a.dailyState = 'no-actionable-items'
            else if (msg.includes('处理完毕')) a.dailyState = 'processed-unverified'
            else if (msg.includes('开始解决')) a.dailyState = 'pending'
        }
    }
    return [...accounts.values()]
}
function readProgress(date = day(), { root = ROOT, directory = DATA } = {}) {
    if (!validDate(date)) throw new Error('INVALID_DATE')
    const issues = [],
        accounts = new Map()
    let logState = 'missing'
    try {
        const p = path.join(root, 'logs', date + '.log')
        if (fs.statSync(p).size > 32 * 1024 * 1024) throw new Error('LOG_TOO_LARGE')
        const logs = parseLogs(fs.readFileSync(p, 'utf8'))
        for (const a of logs) accounts.set(a.id, { id: a.id, label: a.label, log: a, sources: {} })
        logState = logs.length ? 'available' : 'no-account-data'
    } catch (e) {
        if (e.code !== 'ENOENT') {
            logState = 'unreadable'
            issues.push('当天日志不可读或过大。')
        }
    }
    let files = []
    try {
        files = fs.readdirSync(directory)
    } catch (e) {
        if (e.code !== 'ENOENT') issues.push('快照目录不可读。')
    }
    for (const f of files.filter(f =>
        new RegExp(`^${date}-[a-f0-9]{20}-(web|flyout|earn|app|appAndroid)\\.json$`).test(f)
    )) {
        try {
            const p = path.join(directory, f)
            if (fs.statSync(p).size > 2 * 1024 * 1024) throw new Error()
            const s = JSON.parse(fs.readFileSync(p, 'utf8'))
            if (
                s.schemaVersion !== 1 ||
                s.date !== date ||
                !s.value ||
                !['web', 'flyout', 'earn', 'app', 'appAndroid'].includes(s.source)
            )
                throw new Error()
            let a = accounts.get(s.id)
            if (!a) {
                a = { id: s.id, label: s.label, log: null, sources: {} }
                accounts.set(s.id, a)
            }
            a.sources[s.source] = { observedAt: s.observedAt, ...s.value }
        } catch {
            issues.push('有一份快照损坏，已跳过。')
        }
    }
    return {
        schemaVersion: 1,
        date,
        today: day(),
        generatedAt: new Date().toISOString(),
        logState,
        issues,
        accounts: [...accounts.values()].map(account => {
            const execution = require('./retry-work.cjs').read(account.id,date,path.join(directory,'..','run-state'))
            return { ...account, execution, view: compactView({ ...account, execution }, date) }
        }),
        notice: '各渠道口径不同，分别显示。快照只代表标注时间；未知不等于零，处理完毕不等于官方完成。'
    }
}
const fraction = q => (q && q.current !== null && q.max !== null ? `${q.current}/${q.max}` : '未获取')
function compactView(account, date) {
    const { web: w, flyout: f, earn: e, app, appAndroid: android } = account.sources
    const stamp = date.replaceAll('-', '')
    const itemDate = item => item.id?.match(/_(20\d{6})(?:_|$)/)?.[1] || null
    const todayItem = item => !itemDate(item) || itemDate(item) === stamp
    const windowsItem = item =>
        /^WW_Moreactivities_RewardsApp_offer_\d{8}_\d+$/.test(item.id || '') || isQuestChild(item)
    const unique = items => [...new Map(items.filter(p => p.id).map(p => [p.id, p])).values()]
    const appDaily = source =>
        arr(source?.activities).filter(p => /Gamification_DailySet_/.test(p.id) && itemDate(p) === stamp)
    const appMore = source =>
        arr(source?.activities).filter(
            p =>
                todayItem(p) &&
                !p.locked &&
                !windowsItem(p) &&
                p.max > 0 &&
                !/Gamification_DailySet_|(^|_)search(_|$)/i.test(p.id) &&
                (p.kind === 'urlreward' || /_DailyGlobalOffer_/.test(p.id))
        )
    const latest = values =>
        values
            .filter(x => x.source && x.value !== null && x.value !== undefined)
            .sort((a, b) => (Date.parse(b.source.observedAt) || 0) - (Date.parse(a.source.observedAt) || 0))[0]
    const balance = latest([w, f, app, android].map(source => ({ source, value: source?.balance })))
    const reading = latest([android, app].map(source => ({ source, value: source?.reading })))
    // Today's earned points: the flyout carries the official figure while the retired dashboard
    // API cannot answer; keep both so either one can serve as the observation.
    const todayEarned = latest([
        { source: f, value: f?.todayPoints },
        { source: w, value: w?.todayPoints }
    ])
    // Old Cookie-only web snapshots returned another language's catalog. Do not use that list.
    const localizedWeb = !!w?.requestLanguage
    const dailyCandidates = [
        { source: e, value: e?.daily?.length ? e.daily : null },
        { source: w, value: localizedWeb ? w.daily : null },
        ...[app, android].map(source => ({ source, value: appDaily(source).length ? appDaily(source) : null }))
    ]
    const dailyPick = latest(dailyCandidates) || (w?.daily?.length ? { source: w, value: w.daily } : null)
    const moreCandidates = [
        { source: e, value: e?.moreCatalogComplete || e?.more?.length ? arr(e.more).filter(p=>todayItem(p) && !windowsItem(p) && !p.locked && p.max>0) : null },
        { source: w, value: localizedWeb ? arr(w.more).filter(p => todayItem(p) && !windowsItem(p) && !p.locked && p.max > 0) : null },
        ...[app, android].map(source => ({ source, value: appMore(source).length ? appMore(source) : null }))
    ]
    const morePick = latest(moreCandidates)
    const resolveConflicts=(items,candidates,pick)=>items.map(p=>p.complete===false && candidates.some(c=>c.source && c.source!==pick?.source && arr(c.value).some(other=>other.id===p.id && other.complete===true))
        ? {...p,complete:null,current:null,readError:'OFFICIAL_SOURCE_CONFLICT'} : p)
    const daily = resolveConflicts(unique(arr(dailyPick?.value).filter(todayItem)),dailyCandidates,dailyPick)
    const dailyIds = new Set(daily.map(p => p.id))
    const more = resolveConflicts(unique(arr(morePick?.value).filter(p => !dailyIds.has(p.id))),moreCandidates,morePick)
    const sourceName = source => Object.entries(account.sources).find(([, value]) => value === source)?.[0] || null
    const group = (items, pick) => {
        // Locked quest children belong to later days of their weekly schedule; they stay in items
        // so an existing quest stays visible, but do not count toward today's completion.
        const counted = items.filter(p => !isQuestChild(p) || p.locked !== true)
        return {
            source: sourceName(pick?.source),
            emptyConfirmed: pick===morePick && pick?.source===e && e?.moreCatalogComplete===true && !items.length,
            readStatus: items.some(p=>p.readError || typeof p.complete!=='boolean') ? 'unknown'
                : ((pick===dailyPick && e?.dailyReadStatus==='unavailable') || (pick===morePick && e?.moreReadStatus==='unavailable')) && Date.parse(e.observedAt)>Date.parse(pick?.source?.observedAt) ? 'stale' : 'fresh',
            observedAt: pick?.source?.observedAt || null,
            items,
            count: counted.length
                ? {
                      current: counted.every(p => p.complete === true || p.complete === false)
                          ? counted.filter(p => p.complete === true).length
                          : null,
                      max: counted.length
                  }
                : null,
            points:
                counted.length && counted.every(p => num(p.current) !== null && num(p.max) !== null)
                    ? counted.reduce((a, p) => ({ current: a.current + Number(p.current), max: a.max + Number(p.max) }), {
                          current: 0,
                          max: 0
                      })
                    : null
        }
    }
    const usedTimes = [
        balance?.source?.observedAt,
        reading?.source?.observedAt,
        dailyPick?.source?.observedAt,
        morePick?.source?.observedAt,
        f?.observedAt,
        e?.observedAt,
        w?.search ? w.observedAt : null
    ]
        .filter(t => Number.isFinite(Date.parse(t)))
        .sort()
    const mobile = w?.mobile || f?.mobile || account.log?.mobile
    // Windows-exclusive offers live in whichever source carries today's ids: the /earn page while
    // the retired dashboard API is unavailable, that API otherwise. An empty list from a source
    // that was read stays distinct from "no source could be read" via the group's source name.
    // Quest children carry no date stamp; they are current whenever their quest page was read.
    const windowsCandidates = [e, w].map(source => ({
        source,
        value: arr(source?.more).filter(p => windowsItem(p) && todayItem(p))
    }))
    const appPick = latest(windowsCandidates.filter(c => c.source?.catalog || c.source?.windowsRun ||
        c.source?.questSource === 'app' || declaredQuests(c.source).some(q => q.source === 'app')))
    const windowsPick = appPick || latest(windowsCandidates.filter(c => c.value.length || declaredQuests(c.source).length)) || { source: e || w, value: [] }
    const windowsItems = unique(arr(windowsPick.value))
    // Every punch card is reported on its own: the weekly Rewards-App card and campaign cards such
    // as the October monthly card. Declared parents come from the snapshot, children from `more`.
    const windowsQuests = questGroups(
        windowsItems,
        declaredQuests(windowsPick?.source),
        windowsPick?.source?.questSource ?? null
    ).map(quest => ({ ...quest, ...questStats(quest, date), date }))
    const weeklyQuest = windowsQuests.find(q => q.kind === 'weekly') || null
    return {        execution: account.execution || null,
        balance: balance?.value ?? account.log?.balance ?? null,
        todayPoints: todayEarned?.value ?? null,
        search: w?.search || f?.search || account.log?.search || null,
        reading: reading?.value || null,
        mobile: mobile?.max > 0 ? mobile : null,
        daily: group(daily, dailyPick),
        more: group(more, morePick),
        // Locked quest children belong to later days of their schedule, not to today's actionable
        // set; the summary reads them per card below without counting them as work.
        windows: {
            ...group(windowsItems, windowsPick),
            items: windowsItems.map(p => {
                const owner=windowsQuests.find(q=>q.id===p.questId)
                return owner ? {...p,appSource:owner.source,appReadStatus:owner.readStatus || null} : p
            }),
            offers: group(windowsItems.filter(p => !isQuestChild(p)), windowsPick),
            quests: windowsQuests,
            catalog: windowsPick?.source?.catalog ?? null,
            run: windowsPick?.source?.windowsRun ?? null,
            questSource: weeklyQuest?.source ?? null,
            questProgress: weeklyQuest?.progress ?? null
        },
        streakDays: f?.streakDays ?? w?.streakDays ?? null,
        puzzle: f?.puzzle || null,
        streaks: arr(f?.streaks).map(s => {
            if(s.id !== 'sapphire')return s
            const confirmed=[android,app].find(source => source?.checkIn?.evidenceScope==='app-checkin-only' && source.checkIn.status==='complete' &&
                source.checkIn.updatedAt && day(new Date(source.checkIn.updatedAt))===date &&
                source.observedAt && day(new Date(source.observedAt))===date)
            if(!confirmed)return s
            return {...s,complete:true,completionSource:'app-checkin',completionUpdatedAt:confirmed.checkIn.updatedAt,
                completionNote:s.complete===false?'签到接口已确认；面板天数待同步':undefined}
        }),
        updatedAt: usedTimes.at(-1) || null,
        oldestAt: usedTimes[0] || null
    }
}
function summary(data, { color = false, extraStreaks = [] } = {}) {
    const codes = { white: 97, green: 92, red: 91, yellow: 93 }
    const paint = (text, tone = 'white') => color ? `\x1b[${codes[tone]}m${text}\x1b[0m` : text
    const quotaTone = q => q?.complete === true || (num(q?.current) !== null && q?.max > 0 && q.current >= q.max)
        ? 'green' : num(q?.current) !== null && q?.max > 0 ? 'red' : 'yellow'
    const groupTone = g => g.items.length && g.items.every(p => p.complete === true)
        ? 'green' : quotaTone(g.points)
    const points = value => num(value) === null ? '未查询到' : `${value} 分`
    const quotaLine = (title, q) => paint(`${title}：${q ? fraction(q) + ' 分' : '未查询到'}`, quotaTone(q))
    const groupLine = (title, g) => g.emptyConfirmed ? paint(`${title}：今日无可执行项（官方清单已读取）`,'green') : paint(`${title}：${g.items.length ? fraction(g.count) + ' 项，' + fraction(g.points) + ' 分' : '未查询到'}${g.readStatus && g.readStatus!=='fresh'?'（保留旧值或来源冲突，本次待核验）':''}`, g.readStatus && g.readStatus!=='fresh'?'yellow':groupTone(g))
    // Punch cards: one line per card, carrying both denominators — the card's own completion
    // ("5/8 项", from the App's "N/M 任务" text) and today's ("今日可做 x/y 项": x = 今日已完成,
    // y = 今日解锁总数) — plus the still-locked count. 绿 = 今天没有遗留可做项（含 0/0）；
    // 红 = 今天还有解锁未做的项；黄 = 完成数没读到（未知不等于完成）。
    const windowsLines = g => {
        if (!g.items.length && !arr(g.quests).length && !g.catalog)
            return [
                paint(
                    g.source
                        ? 'Windows Rewards App 任务：未查询到（每日 16:00 更新）'
                        : 'Windows Rewards App 任务：官方清单未能读取（查询失败，不等于当日无任务）',
                    'red'
                )
            ]
        const out = []
        if (g.run?.status === 'failed') out.push(paint(`Windows Rewards App 通道：读取或执行失败（${g.run.errorCode}），未确认全部完成`, 'yellow'))
        if (g.catalog?.readStatus === 'failed') out.push(paint(`Windows Rewards App 任务目录：读取失败（${g.catalog.errorCode || 'UNKNOWN'}）`, 'yellow'))
        for (const issue of arr(g.catalog?.unresolved)) out.push(paint(`Windows Rewards App 任务：${issue.title || '未识别卡片'}，读取失败（${issue.errorCode}）`, 'yellow'))
        if (g.offers?.items?.length) out.push(groupLine('Windows Rewards App 任务', g.offers))
        for (const quest of arr(g.quests)) {
            const stats = questStats(quest, quest.date ?? null)
            const today = quest.today || stats.today
            const label = questLabel(quest)
            if (quest.source === 'web') {
                out.push(
                    paint(
                        `Windows Rewards App 任务：${label} 完成数未读取（web 预览，解锁与完成状态以应用内为准）`,
                        'yellow'
                    )
                )
                continue
            }
            const leftover = today.unlocked - today.done
            const tail = [!stats.counted && ['failed', 'stale'].includes(quest.readStatus)
                ? '今日可做：未读取' : `今日可做 ${today.done}/${today.unlocked} 项`]
            if (quest.readStatus === 'failed' || quest.readStatus === 'stale')
                tail.push(`${quest.readStatus === 'failed' ? '本次读取失败' : '保留上次应用读数'}${quest.readError ? `（${quest.readError}）` : ''}${quest.observedAt ? `，数据时间 ${new Date(quest.observedAt).toLocaleString('zh-CN', { hour12: false })}` : ''}`)
            else if (quest.progressSource === 'app-stale' && quest.observedAt)
                tail.push(`应用读数来自 ${new Date(quest.observedAt).toLocaleString('zh-CN', { hour12: false })}`)
            if (stats.manual.length) tail.push(`其中 ${stats.manual.length} 项需在应用内手动处理`)
            if (stats.deferred.length) tail.push(`另有 ${stats.deferred.length} 项跨日进行中`)
            if (stats.locked.length) tail.push(`待解锁 ${stats.locked.length} 项`)
            const registered = num(quest.declaredChildren)
            const head = stats.counted
                ? `${label} ${stats.done}/${stats.total} 项`
                : `${label} 完成数未读取（今日可见 ${quest.children.length} 项` +
                  (registered !== null && registered !== quest.children.length ? `，登记 ${registered} 项` : '') +
                  `）`
            out.push(
                paint(
                    `Windows Rewards App 任务：${head}，${tail.join('，')}`,
                    !stats.counted || ['failed', 'stale'].includes(quest.readStatus) ? 'yellow' : leftover > 0 ? 'red' : 'green'
                )
            )
        }
        if (!out.length) out.push(groupLine('Windows Rewards App 任务', g))
        return out
    }
    const lines = [paint(`========== ${data.date} 积分与任务进度 ==========`)]
    if (!data.accounts.length) lines.push(paint('未查询到账户进度。', 'yellow'))
    for (const [accountIndex, a] of data.accounts.entries()) {
        const v = compactView(a, data.date)
        lines.push('',
            paint(`账户：${a.label}`),
            paint(`积分余额：${points(v.balance)}`),
            paint(`今日积分：${points(v.todayPoints)}`),
            paint(`更新时间：${v.updatedAt ? new Date(v.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '未查询到'}`),
            '',
            quotaLine('PC / Edge 搜索', v.search),
            quotaLine('App 阅读', v.reading),
            groupLine('每日任务', v.daily),
            groupLine('更多活动', v.more),
                        ...windowsLines(v.windows))
        if (v.execution) {
            const unknown = Object.entries(v.execution.tasks || {}).filter(([,t])=>['unknown','failed','running'].includes(t.status))
            for(const [key,t] of unknown) lines.push(paint(`网页/移动端待核验：${require('./retry-work.cjs').LABELS[key] || key}（${t.errorCode || '结果未知'}）；未重复执行已完成项`, 'yellow'))
        }
        if (v.mobile) lines.push(quotaLine('移动搜索', v.mobile))
        lines.push('',
            paint(`每日任务连续天数：${v.streakDays ?? '未查询到'}${v.streakDays === null ? '' : ' 天'}`),
            paint(`拼图进度：${v.puzzle ? fraction(v.puzzle) : '未查询到'}`), '')
        // 打卡行：Rewards 自带的四条连续打卡，以及可选扩展注入的同形状行。
        const streakLine = s => paint(
            `${String(s.title).replace('必应应用签到', '必应 App 签到')}：${s.note !== undefined ? s.note : `${fraction(s)} 天`}（今日${s.complete === true ? '已完成' : s.complete === false ? '未完成' : '未查询到'}）`,
            s.complete === true ? 'green' : s.complete === false ? 'red' : 'yellow')
        for (const s of v.streaks) lines.push(streakLine(s)+(s.completionNote?' '+s.completionNote:''))
        // 独立项目的成果行是全局的（不属于某个账户）：只挂在最后一个账户的打卡组之后，避免多账户时重复。
        if (accountIndex === data.accounts.length - 1)
            for (const s of arr(extraStreaks).filter(Boolean)) lines.push(streakLine(s))
        const pending = [...v.daily.items, ...v.more.items, ...v.windows.items].filter(
            p => p.complete !== true && p.locked !== true
        )
        if (pending.length) {
            lines.push('', paint('待完成任务：'))
            for (const p of pending) {
                const isManual =
                    isQuestChild(p) &&
                    p.appSource !== 'web' &&
                    !['failed', 'stale'].includes(p.appReadStatus) &&
                    !p.manualReason &&
                    !questClickable(p)
                lines.push(
                    paint(
                        isQuestChild(p) ? `${p.title}：${p.appSource==='web' ? '应用状态未核验（web 预览）' : ['failed','stale'].includes(p.appReadStatus) ? '上次未完成，本次待核验' : p.manualReason || (questClickable(p) ? '今日可做（未完成）' : '需在应用内手动处理')}` : `${p.title}：${fraction(p)} 分`,
                        quotaTone(p)
                    )
                )
                if (isManual) {
                    const direct = safeManualUrl(p)
                    const appLink = terminalLink('ms-rewards://', 'ms-rewards://', color)
                    const parts = [`打开应用：${appLink}`, ...(direct ? [`直达链接：${terminalLink(direct, direct, color)}`] : [])]
                    lines.push(paint('  ' + parts.join(' | '), 'yellow'))
                }
            }
        }
        if (v.oldestAt && Date.parse(v.updatedAt) - Date.parse(v.oldestAt) > 60000)
            lines.push('', paint(`部分数据来自：${new Date(v.oldestAt).toLocaleString('zh-CN', { hour12: false })}`, 'yellow'))
    }
    return lines.join('\n') + '\n'
}

module.exports = {
    ROOT,
    DATA,
    day,
    num,
    bool,
    str,
    arr,
    validDate,
    idFor,
    labelFor,
    quota,
    flightPayloads,
    questAnchors,
    normalizeQuest,
    isQuestChildId,
    isQuestChild,
    questKind,
    questIdForChild,
    questClickable,
    questLabel,
    questGroups,
    questStats,
    todayCardProgress,
    questProgressFromText,
    declaredQuests,
    mergeAppQuestState,
    readObservation,
    appQuestCardInfo,
    normalizeWeb,
    normalizeFlyout,
    normalizeApp,
    normalizeEarn,
    preserveAppQuestChildren,
    saveObservation,
    parseLogs,
    readProgress,
    fraction,
    compactView,
    summary
}
