'use strict'
const path = require('node:path')
const { day, normalizeEarn, normalizeQuest, questKind, questLabel, todayCardProgress, mergeAppQuestState, readObservation, saveObservation, labelFor } = require('../model.cjs')
const collector = require('../collector.cjs')
const { tasks, report, quests, questReport } = require('./core.cjs')
const { execute, executeQuest } = require('./retry-executor.cjs')
const driver = require('./driver.cjs')
const auth = require('./auth.cjs')
const { lockFile, guard, pause } = require('./lifecycle.cjs')

const MESSAGES = {
    REWARDS_APP_IN_USE: '已尝试自动退出并重启 Rewards 应用，但 WebView2 连接仍建立不起来；请手动完全退出应用（窗口和托盘图标）后重试。',
    BACKGROUND_TASK_UNSUPPORTED: '该任务入口需要新窗口、外部程序或尚未验证的操作，后台模式已停止，未点击该任务。',
    BACKGROUND_NAVIGATION_UNVERIFIED: '已尝试一次任务操作，但未确认后台跳转拦截；停止，不重复点击。',
    WEBVIEW_CDP_UNAVAILABLE: '官方应用未开放 WebView2 连接，已停止。没有改用身份伪装或直接上报。',
    APP_PAGE_OR_LOGIN_UNAVAILABLE: '未找到唯一的官方 Rewards 页面，可能需要你先在应用中完成登录。',
    APP_SIGNED_OUT: '官方 Rewards 应用当前未登录（其WebView2会话已失效）。run 模式会自动尝试恢复登录：先用脚本保存的桌面会话，失败再用 .env 账号密码在应用内登录；check/probe 保持只读，不改变登录态。',
    ACCOUNT_PROFILE_NOT_READY: '应用页面未出现账户面板：可能启动较慢或界面变化；可稍后重试，或运行 probe 检查页面实际内容。',
    OPEN_EARN_PAGE_REQUIRED: '应用必须打开积分赚取页面；请手动打开该页、退出应用，然后重试。',
    CARD_NOT_UNIQUE: '未能唯一识别任务控件，已停止；需要调整定位规则，不会猜坐标点击。',
    APP_CARD_LOCKED_OR_DISABLED: '任务在应用内仍锁定或不可用，已停止。',
    APP_CARD_ALREADY_COMPLETE_REFRESH_REQUIRED: '界面显示已完成但查询尚未一致，已停止；稍后只读检查即可。',
    OFFICIAL_COMPLETION_UNVERIFIED: '本轮恢复与重试已结束，仍有任务未核实完成；保留未完成状态。',
    ACCOUNT_MISMATCH: '应用账户与选定的脚本账户不一致，已停止。',
    ACCOUNT_ID_UNAVAILABLE: '无法可靠核对应用与脚本账户是否一致，已停止。',
    NO_WINDOWS_TASK_DATA: '未获取当天 Windows 专属清单；未知不等于没有任务。',
    QUEST_CARD_NOT_FOUND: '应用内未找到该周卡任务的可点击控件（可能界面已变更）；已停止，可用 probe 只读检查。',
    UNKNOWN_TASK_STATE: '任务官方状态不完整，已停止。',
    DATE_CHANGED: '日期已切换，停止处理旧日期任务。',
    EXISTING_WEBVIEW_ENV: '检测到已有 WebView2 环境覆盖，未改写或启动应用。',
    ALREADY_RUNNING:
        '另一个本模块实例可能正在运行。若上次异常退出，请确认模块和 Rewards 应用都已关闭后，再手动移除 windows-rewards/run.lock。',
    SESSION_SELECTION_REQUIRED: '请使用 --account=N 选择账户（从 1 开始），默认不自动处理多个账户。',
    LOGIN_REQUIRED: '本地没有已保存的脚本会话；请先完整运行一次网页任务生成会话。',
    NO_SAVED_CREDENTIALS: '.env 中没有与该账户匹配的可用密码；自动登录只能做到会话恢复，请手动打开应用完成登录。',
    AUTO_LOGIN_EXTERNAL: '点击“登录”后应用没有在内部打开登录页（可能拉起了外部浏览器）；无法自动登录，请手动在应用内登录。',
    AUTO_LOGIN_REJECTED: '自动登录被微软拒绝（密码可能不正确，或账户要求额外验证）；凭据不会重试，请手动打开应用完成登录。',
    AUTO_LOGIN_UNSUPPORTED_STATE: '登录流程出现了无法自动处理的页面（验证码、身份验证或未知界面）；请手动打开应用完成登录。',
    CANCELLED: '运行已中止（Ctrl+C 或达到十五分钟上限）；已执行清理。'
}
function options(args) {
    const mode = args[0] || 'check'
    if (!['check', 'probe', 'run', 'login'].includes(mode)) throw Error('用法：check | probe | run | login [--account=N] [--limit=1..5]')
    const result = { mode, limit: 5, account: null }
    for (const arg of args.slice(1)) {
        const match = /^--(limit|account)=(\d+)$/.exec(arg)
        if (!match) throw Error('未知参数')
        result[match[1]] = Number(match[2])
    }
    if (!Number.isInteger(result.limit) || result.limit < 1 || result.limit > 5) throw Error('INVALID_LIMIT')
    if (result.account !== null && (!Number.isInteger(result.account) || result.account < 1))
        throw Error('SESSION_SELECTION_REQUIRED')
    return result
}
function identity(raw) {
    // ruid changed during App startup while dashboard ePuid stayed identical
    // (2026-09-08). Prefer the dashboard account field, not the rotating ruid.
    const value = raw?.dashboard?.userStatus?.ePuid || raw?.profile?.ruid
    return typeof value === 'string' && value.length > 0 ? value : null
}
function assertIdentity(expected, actual) {
    if (!expected || !actual) throw Error('ACCOUNT_ID_UNAVAILABLE')
    if (expected !== actual) throw Error('ACCOUNT_MISMATCH')
}
async function preflight(session, date, { probeIdentity = true } = {}) {
    const client = new (require('impit').Impit)({ browser: 'chrome', timeout: 30000 })
    const fetch = client.fetch.bind(client)
    // Today's offer list comes from the /earn page. The dashboard API this used to call answers
    // 302 into a login flow even inside a signed-in browser (since 2026-09-16), which used to
    // abort this module before the App was ever launched.
    const html = await collector.get(
        collector.URLS.earn,
        session.cookies,
        null,
        { acceptLanguage: session.acceptLanguage },
        fetch,
        { parse: 'text', timeout: 30000 }
    )
    const earned = normalizeEarn(html, date)
    // Every punch card gets its own structure read from its web quest page. Web rendering does not
    // reflect the App's own unlock schedule (2026-09-27 probe), so these flags are previews; the
    // App-side read in run mode is authoritative and every card is recorded on its own.
    const webChildren = new Map()
    const quests = []
    for (const parent of (earned.quests || [])) {
        let children = []
        try {
            const questHtml = await collector.get(
                `https://rewards.bing.com/earn/quest/${parent.id}`,
                session.cookies,
                null,
                { acceptLanguage: session.acceptLanguage },
                fetch,
                { parse: 'text', timeout: 30000 }
            )
            children = normalizeQuest(questHtml, parent.id).children
        } catch {}
        webChildren.set(parent.id, children)
        quests.push({
            id: parent.id,
            title: parent.title || null,
            titleSource: parent.title ? 'web-index' : null,
            kind: questKind(parent.id),
            source: 'web',
            children: children.length,
            progress: null
        })
    }
    const weekly = quests.find(card => card.kind === 'weekly') || null
    const quest = weekly
        ? { id: weekly.id, title: weekly.title, children: webChildren.get(weekly.id) || [], source: 'web' }
        : null
    const snapshot = {
        ...earned,
        quests,
        more: [...earned.more, ...[...webChildren.values()].flat()],
        ...(quest ? { quest, questSource: 'web' } : {})
    }
    // Cross-checking the account id against the dashboard API is best effort now. When that
    // endpoint is unavailable, the App's own profile panel check stays authoritative.
    const fingerprint = value => typeof value==='string' ? require('node:crypto').createHash('sha256').update(value).digest('hex').slice(0,12) : null
    let identityValue = null, identityMeta = { ruid: null, ePuid: null }
    if (probeIdentity) {
        try {
            const raw = await collector.get(
                collector.URLS.web,
                session.cookies,
                null,
                { acceptLanguage: session.acceptLanguage },
                fetch,
                { timeout: 30000 }
            )
            identityValue = identity(raw)
            identityMeta = { ruid: fingerprint(raw?.profile?.ruid), ePuid: fingerprint(raw?.dashboard?.userStatus?.ePuid) }
        } catch {}
    }
    return { snapshot, identity: identityValue, identityMeta }
}
function print(snapshot, date) {
    console.log(report(snapshot, date).text)
    console.log(
        `当前积分：${snapshot.balance ?? '未获取'}；查询时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`
    )
    for (const p of tasks(snapshot, date).filter(p => p.complete !== true))
        console.log(
            `  ${p.title}：${p.current ?? '未知'}/${p.max ?? '未知'}；${p.locked ? '需进入官方应用核对入口' : '未完成/待核实'}`
        )
    // One block per punch card: completion (总完成数), 今日可做 x/y (今日已完成/今日解锁总数) and the
    // still-locked items are reported for the weekly card and for campaign cards alike.
    for (const card of quests(snapshot)) {
        const r = questReport(snapshot, { questId: card.id })
        const progress = card.progress
        const today = todayCardProgress(
            { ...card, children: r.children, progress, progressBaseline: r.progressBaseline },
            date
        )
        const doneText = progress
            ? `${progress.current}/${progress.max} 项已完成`
            : '官方完成数未读取（可见 ' + r.children.length + ' 项）'
        const todayText = card.source === 'web' || (!progress && ['failed', 'stale'].includes(card.readStatus))
            ? '今日可做：未读取' : `今日可做 ${today.done}/${today.unlocked} 项`
        console.log(
            `${questLabel(card)}：${doneText}；${todayText}` +
                (r.manual.length ? `；其中 ${r.manual.length} 项需在官方应用内手动处理` : '') +
                (r.deferred.length ? `；另有 ${r.deferred.length} 项跨日进行中` : '') +
                (r.locked.length ? `；待解锁 ${r.locked.length} 项` : '') +
                (card.source === 'app' ? '' : '（web 预览；解锁与完成状态以应用内为准）') +
                (['failed', 'stale'].includes(card.readStatus) ? `；${card.readStatus === 'failed' ? '本次读取失败' : '保留上次读数'}（${card.readError || '待核实'}）${card.observedAt ? '，应用数据时间 ' + card.observedAt : ''}` : '')
        )
        for (const p of r.pending) console.log(`  ${p.title}：今日可点击`)
        for (const p of r.manual) console.log(`  ${p.title}：需在官方应用内手动处理`)
        for (const p of r.deferred) console.log(`  ${p.title}：${p.manualReason}`)
        for (const p of r.locked) console.log(`  ${p.title}：待解锁`)
    }
}
async function loginFlow(session) {
    const lock = path.join(__dirname, 'run.lock')
    const release = lockFile(lock)
    const abort = new AbortController()
    const cancel = () => abort.abort()
    process.once('SIGINT', cancel)
    process.once('SIGTERM', cancel)
    const deadline = setTimeout(cancel, 900000)
    let connection = null,
        phase = 'APP_LAUNCH'
    try {
        connection = await driver.launch({ signal: abort.signal })
        phase = 'ACCOUNT_CHECK'
        const result = await auth.ensureSignedIn(connection.page, session, {
            root: path.join(__dirname, '..', '..'),
            log: console.log
        })
        console.log(`登录核对通过（方式：${result.method}）；应用账户：${labelFor(session.email)}。`)
    } catch (error) {
        require('../diagnostics.cjs').write(`PC_FAILED phase=${phase} ${error.stack || error.message}`)
        throw error
    } finally {
        try {
            if (connection) await connection.cleanup()
        } finally {
            clearTimeout(deadline)
            process.removeListener('SIGINT', cancel)
            process.removeListener('SIGTERM', cancel)
            release()
        }
    }
}
async function main(args = process.argv.slice(2), dependencies = {}) {
    const opt = options(args), date = day()
    const sessions = dependencies.sessions || collector.loadSessions()
    if (!sessions.length) throw Error('LOGIN_REQUIRED')
    if (sessions.length !== 1 && opt.account === null) {
        sessions.forEach((s, i) => console.log((i + 1) + '：' + labelFor(s.email)))
        throw Error('SESSION_SELECTION_REQUIRED')
    }
    const session = sessions[(opt.account || 1) - 1]
    if (!session) throw Error('SESSION_SELECTION_REQUIRED')
    const { AppReader, codeOf, critical, retryable, verifyWithRecovery } = require('./app-reader.cjs')
    const save = value => {
        // A query crossing midnight must not seed tomorrow's baseline with today's state.
        if (day() !== date) return
        return (dependencies.save || (v => saveObservation(session.email, 'earn', v)))({
            ...value, requestLanguage: session.acceptLanguage
        })
    }
    const stored = dependencies.stored ?? readObservation(session.email, 'earn')
    console.log('账户：' + labelFor(session.email) + '；模式：' + opt.mode)
    if (opt.mode === 'login') return loginFlow(session)
    if (opt.mode === 'check') {
        const { snapshot } = await preflight(session, date, { probeIdentity: false })
        if (day() !== date) throw Error('DATE_CHANGED')
        const value = stored ? mergeAppQuestState(stored, snapshot) : snapshot
        save(value)
        print(value, date)
        return value
    }
    // App discovery must run even when the saved web session's catalog is empty or unavailable.
    const release = dependencies.release || lockFile(path.join(__dirname, 'run.lock'))
    const abort = new AbortController(), cancel = () => abort.abort()
    process.once('SIGINT', cancel)
    process.once('SIGTERM', cancel)
    const deadline = setTimeout(cancel, 900000)
    const today = () => { guard(abort.signal); return day() }
    const appDriver = dependencies.driver || driver
    let connection, page, reader, phase = 'APP_LAUNCH'
    let known = stored || { more: [], quests: [] }
    const persist = value => { known = value; save(value); return value }
    const rawRecover = async mode => {
        guard(abort.signal)
        if (mode === 'restart') {
            phase = 'APP_CYCLE_CLEANUP'
            if (connection) await connection.cleanup()
            connection = null
            phase = 'APP_LAUNCH'
            connection = await appDriver.launch({ signal: abort.signal })
            page = connection.page
        } else {
            phase = 'APP_REFRESH'
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 })
        }
    }
    const verify = () => verifyWithRecovery({
        verify: async () => {
            phase = 'ACCOUNT_CHECK'
            guard(abort.signal)
            if (opt.mode === 'run') await auth.ensureSignedIn(page, session, {
                root: path.join(__dirname, '..', '..'), log: console.log
            })
            else await appDriver.verifyAccount(page, session.email)
        }, recover: rawRecover, log: console.log
    })
    const recover = async mode => { await rawRecover(mode); await verify() }
    const readSafely = async card => {
        for (let attempt = 0; attempt < 3; attempt++) {
            try { phase = 'QUEST_READ'; return await reader.readCard(card) }
            catch (error) {
                if (critical(error) || attempt === 2) throw error
                console.log('任务读取暂未成功，' + (attempt === 0 ? '刷新' : '重启') + '后重读：' + card.title)
                await recover(attempt === 0 ? 'refresh' : 'restart')
            }
        }
    }
    const readAll = async () => {
        for (const card of reader.cards) {
            try { await readSafely(card) }
            catch (error) { if (critical(error)) throw error }
        }
    }
    const readCatalog = async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
            try { phase = 'APP_CATALOG'; return await reader.catalog() }
            catch (error) {
                if (critical(error) || attempt === 2) throw error
                await recover(attempt === 0 ? 'refresh' : 'restart')
            }
        }
    }
    try {
        persist({ ...known, windowsRun: { status: 'running', observedAt: new Date().toISOString(),
            previousFailure: known.windowsRun?.status === 'failed' ? {errorCode:known.windowsRun.errorCode,observedAt:known.windowsRun.observedAt} : known.windowsRun?.previousFailure || null } })
        console.log('官方 App 卡片版：读取应用内完整目录；先逐卡读取，再执行已支持的任务。')
        connection = await appDriver.launch({ signal: abort.signal })
        page = connection.page
        console.log('官方 App 版本：' + connection.version)
        await verify()
        phase = 'EARN_PAGE'
        const entry = await appDriver.earnPage(page)
        reader = new AppReader({ getPage: () => page, entry, base: known,
            save: persist, log: console.log, now: today, date })
        await readCatalog()
        await readAll()
        let remaining = opt.limit
        const actionErrors = []
        let lastTaskGroup = null
        const taskGap = async group => {
            if (lastTaskGroup && lastTaskGroup !== group) {
                const ms = new (require('../../dist/util/Utils.js').default)().randomDelay(5000, 15000)
                console.log('任务卡间随机等待 ' + (ms / 1000).toFixed(1) + ' 秒。')
                await pause(ms, abort.signal)
            }
            lastTaskGroup = group
        }
        if (opt.mode === 'run') {
            // Legacy dated offers are still supported. Their HTTP state is supplementary;
            // failure here cannot remove the App-discovered quest catalog.
            const legacy = tasks(reader.known, date)
            if (legacy.some(p => p.complete !== true)) {
                const result = await execute({ date, limit: remaining, now: today,
                    read: async () => {
                        const result = await preflight(session, date, { probeIdentity: false })
                        return reader.persist(mergeAppQuestState(reader.known, result.snapshot))
                    }, recover, pause: ms => pause(ms, abort.signal), log: console.log,
                    click: async task => {
                        if (page.url() !== entry) {
                            await page.goto(entry, { waitUntil: 'domcontentloaded', timeout: 15000 })
                            await verify()
                        }
                        await taskGap('legacy')
                        return appDriver.clickTask(page, task)
                    } })
                remaining -= Math.min(remaining, legacy.filter(p => p.complete !== true).length)
                if (result.pending) actionErrors.push(Error('OFFICIAL_COMPLETION_UNVERIFIED'))
            }
            // Every card has already been read, even if the click budget is exhausted.
            for (const card of [...reader.cards]) {
                const meta = reader.known.quests.find(q => q.id === card.id)
                if (meta?.readStatus !== 'fresh') continue
                const state = questReport(reader.known, { questId: card.id })
                if (!state.pending.length || remaining <= 0) continue
                phase = 'TASK_CLICK'
                try {
                    const result = await executeQuest({ date, limit: remaining, questId: card.id,
                        now: today, read: () => readSafely(card), recover,
                        pause: ms => pause(ms, abort.signal), log: console.log,
                        click: async child => {
                            guard(abort.signal)
                            await taskGap(card.id)
                            console.log('尝试正常点击：' + child.title)
                            const monitor = await appDriver.clickQuestChild(page, child)
                            if (monitor) console.log('官方控件点击完成；已抑制跳转 ' + monitor.navigationSuppressed + ' 次，接下来复读核验。')
                        } })
                    console.log(questLabel(card) + '：已核验 ' + result.outcomes.filter(o => o.status === 'verified').length + ' 项。')
                } catch (error) {
                    if (critical(error)) throw error
                    actionErrors.push(error)
                    console.error(questLabel(card) + '：执行未确认（' + codeOf(error) + '），继续读取其他卡片。')
                }
                remaining -= Math.min(remaining, state.pending.length)
            }
            // Read the actual directory again after execution; added cards cannot go unnoticed.
            await readCatalog()
            await readAll()
        }
        known = reader.known
        console.log('APP_CATALOG_IDS=' + JSON.stringify(known.catalog.cardIds))
        print(known, date)
        if (known.catalog.readStatus !== 'fresh') throw Error('APP_CATALOG_INCOMPLETE')
        if (known.quests.some(q => q.readStatus !== 'fresh')) throw Error('APP_CARD_READ_FAILED')
        const supportedPending = quests(known).reduce((n, q) => n + questReport(known, { questId: q.id }).pending.length, 0)
        if (opt.mode === 'run' && (supportedPending || tasks(known, date).some(p => p.complete !== true)))
            throw Error('OFFICIAL_COMPLETION_UNVERIFIED')
        if (actionErrors.length) throw actionErrors[0]
        persist({ ...known, windowsRun: { status: 'success', observedAt: new Date().toISOString(),
            previousFailure: known.windowsRun?.status === 'failed' ? known.windowsRun : known.windowsRun?.previousFailure || null } })
        if (quests(known).some(q => questReport(known, { questId: q.id }).manual.length))
            console.log('已完成应用读取；仍有需手动处理的活动，详见逐卡清单。')
        if (quests(known).some(q => q.deferred.length))console.log('跨日任务保持进行中，等待日期条件；不计为本轮执行失败。')
        if (opt.mode === 'probe') console.log('只读核对完成，未点击任何任务。')
        return known
    } catch (error) {
        const code = codeOf(error)
        known = reader?.known || known
        const beforeCatalog = !reader || phase === 'APP_CATALOG'
        persist({ ...known,
            ...(beforeCatalog ? { catalog: { ...known.catalog, readStatus: 'failed', errorCode: code } } : {}),
            quests: (known.quests || []).map(q => beforeCatalog ? { ...q, readStatus: 'failed', readError: code } : q),
            windowsRun: { status: 'failed', errorCode: code, retryable: retryable(code), observedAt: new Date().toISOString() } })
        require('../diagnostics.cjs').write('PC_FAILED phase=' + phase + ' code=' + code + ' ' + JSON.stringify({code:error.code,stack:error.stack,cause:error.cause?.stack}))
        console.error('Windows 通道未成功：' + code + '；失败状态已保存。')
        throw error
    } finally {
        try { if (connection) await connection.cleanup() }
        finally {
            clearTimeout(deadline)
            process.removeListener('SIGINT', cancel)
            process.removeListener('SIGTERM', cancel)
            release()
        }
    }
}
if (require.main === module)
    main().catch(e => {
        // Browser/network exception strings can contain URLs, account information and tokens. Never print them.
        console.error(
            MESSAGES[e.message] ||
                `已安全停止（${/^[A-Z_]+$/.test(e.message) ? e.message : 'CONNECTION_OR_PAGE_CHECK_FAILED'}）；没有自动重试任务。`
        )
        process.exitCode = e.message === 'CANCELLED' ? 130 : 1
    })
module.exports = { options, identity, assertIdentity, preflight, main }
