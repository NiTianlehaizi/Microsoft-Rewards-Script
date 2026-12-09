'use strict'
const path = require('node:path')
const { day, normalizeWeb, saveObservation, labelFor } = require('../model.cjs')
const collector = require('../collector.cjs')
const { tasks, report, execute, selectCard } = require('./core.cjs')
const driver = require('./driver.cjs')
const { lockFile, guard, pause } = require('./lifecycle.cjs')

const MESSAGES = {
    HIDDEN_TARGET_RENDER_UNVERIFIED: '目标页文档已加载，但搜索结果未确认可见；测试版停止，不重复点击。请只读核对任务是否已经获分。',
    CLOSE_EXISTING_REWARDS_APP: '检测到 Rewards 应用正在使用，已跳过；不会接管或关闭已有窗口。',
    BACKGROUND_TASK_UNSUPPORTED: '该任务入口需要新窗口、外部程序或尚未验证的操作，后台模式已停止，未点击该任务。',
    BACKGROUND_NAVIGATION_UNVERIFIED: '已尝试一次任务操作，但未确认后台跳转拦截；停止，不重复点击。',
    WEBVIEW_CDP_UNAVAILABLE: '官方应用未开放 WebView2 连接，已停止。没有改用身份伪装或直接上报。',
    APP_PAGE_OR_LOGIN_UNAVAILABLE: '未找到唯一的官方 Rewards 页面，可能需要你先在应用中完成登录。',
    OPEN_EARN_PAGE_REQUIRED: '应用必须打开积分赚取页面；请手动打开该页、退出应用，然后重试。',
    CARD_NOT_UNIQUE: '未能唯一识别任务控件，已停止；需要调整定位规则，不会猜坐标点击。',
    APP_CARD_LOCKED_OR_DISABLED: '任务在应用内仍锁定或不可用，已停止。',
    APP_CARD_ALREADY_COMPLETE_REFRESH_REQUIRED: '界面显示已完成但查询尚未一致，已停止；稍后只读检查即可。',
    OFFICIAL_COMPLETION_UNVERIFIED: '已操作一次，但未核实官方完成；已停止，不重复提交。',
    ACCOUNT_MISMATCH: '应用账户与选定的脚本账户不一致，已停止。',
    ACCOUNT_ID_UNAVAILABLE: '无法可靠核对应用与脚本账户是否一致，已停止。',
    NO_WINDOWS_TASK_DATA: '未获取当天 Windows 专属清单；未知不等于没有任务。',
    UNKNOWN_TASK_STATE: '任务官方状态不完整，已停止。',
    DATE_CHANGED: '日期已切换，停止处理旧日期任务。',
    EXISTING_WEBVIEW_ENV: '检测到已有 WebView2 环境覆盖，未改写或启动应用。',
    ALREADY_RUNNING:
        '另一个本模块实例可能正在运行。若上次异常退出，请确认模块和 Rewards 应用都已关闭后，再手动移除 windows-rewards/run.lock。',
    SESSION_SELECTION_REQUIRED: '请使用 --account=N 选择账户（从 1 开始），默认不自动处理多个账户。',
    LOGIN_REQUIRED: '现有登录态已失效，本模块不会自动登录。',
    CANCELLED: '运行已中止（Ctrl+C 或达到三分钟上限）；已执行清理，没有重试任务。'
}
function options(args) {
    const mode = args[0] || 'check'
    if (!['check', 'probe', 'run'].includes(mode)) throw Error('用法：check | probe | run [--limit=1..5] [--account=N]')
    const result = { mode, limit: 1, account: null }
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
    const value = raw?.profile?.ruid || raw?.dashboard?.userStatus?.ePuid
    return typeof value === 'string' && value.length > 0 ? value : null
}
function assertIdentity(expected, actual) {
    if (!expected || !actual) throw Error('ACCOUNT_ID_UNAVAILABLE')
    if (expected !== actual) throw Error('ACCOUNT_MISMATCH')
}
async function preflight(session, date) {
    const client = new (require('impit').Impit)({ browser: 'chrome', timeout: 12000 })
    const raw = await collector.get(
        collector.URLS.web,
        session.cookies,
        null,
        { acceptLanguage: session.acceptLanguage },
        client.fetch.bind(client)
    )
    return { snapshot: normalizeWeb(raw, date), identity: identity(raw) }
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
}
async function main(args = process.argv.slice(2)) {
    const opt = options(args),
        date = day()
    const sessions = collector.loadSessions()
    if (!sessions.length) throw Error('LOGIN_REQUIRED')
    if (sessions.length !== 1 && opt.account === null) {
        sessions.forEach((s, i) => console.log(`${i + 1}：${labelFor(s.email)}`))
        throw Error('SESSION_SELECTION_REQUIRED')
    }
    const session = sessions[(opt.account || 1) - 1]
    if (!session) throw Error('SESSION_SELECTION_REQUIRED')
    console.log(`账户：${labelFor(session.email)}；模式：${opt.mode}`)
    const first = await preflight(session, date)
    if (day() !== date) throw Error('DATE_CHANGED')
    saveObservation(session.email, 'web', { ...first.snapshot, requestLanguage: session.acceptLanguage })
    print(first.snapshot, date)
    if (opt.mode === 'check') return
    const items = tasks(first.snapshot, date)
    if (!items.length) throw Error('NO_WINDOWS_TASK_DATA')
    if (opt.mode === 'run' && items.every(p => p.complete === true)) {
        console.log('官方确认今天的 Windows 专属任务已全部完成；跳过，不启动应用。')
        return
    }
    const lock = path.join(__dirname, '../windows-rewards/run.lock')
    const release = lockFile(lock)
    const abort = new AbortController()
    const cancel = () => abort.abort()
    process.once('SIGINT', cancel)
    process.once('SIGTERM', cancel)
    const deadline = setTimeout(cancel, 180000)
    const today = () => {
        guard(abort.signal)
        return day()
    }
    let connection, phase = 'APP_LAUNCH'
    try {
        console.log('后台模式：隐藏启动官方应用，不调用前台切换或系统鼠标键盘；无法后台执行时停止。Ctrl+C 可中止。')
        connection = await driver.launch({ signal: abort.signal })
        const page = connection.page
        phase = 'ACCOUNT_CHECK'
        await driver.verifyAccount(page, session.email)
        phase = 'EARN_PAGE'
        const entry = await driver.earnPage(page)
        const read = async () => {
            phase = 'OFFICIAL_PROGRESS_QUERY'
            if (today() !== date) throw Error('DATE_CHANGED')
            // App rn_S/_C_Auth sessions do not authenticate the legacy web API.
            // Verify the App account in its real profile panel, then use the authorized saved web session for read-only checks.
            const refreshed = await preflight(session, date)
            if (today() !== date) throw Error('DATE_CHANGED')
            assertIdentity(first.identity, refreshed.identity)
            const snapshot = refreshed.snapshot
            saveObservation(session.email, 'web', { ...snapshot, requestLanguage: session.acceptLanguage })
            return snapshot
        }
        const snapshot = await read()
        if (opt.mode === 'probe') {
            const available = await driver.cards(page)
            console.log(
                `已连接官方 WebView2；版本 ${connection.version}；读取到 ${available.filter(c => c.visible).length} 个可见链接/按钮。`
            )
            const candidates = tasks(snapshot, date)
            const matched = candidates.filter(p => {
                try {
                    selectCard(available, p, { allowCompleted: true })
                    return true
                } catch {
                    return false
                }
            }).length
            console.log(
                `账号一致性已核对；唯一定位专属任务卡片 ${matched}/${candidates.length}。未点击任何任务，实际获分尚未验证。`
            )
            print(snapshot, date)
            if (matched !== candidates.length) throw Error('CARD_NOT_UNIQUE')
            return
        }
        if (!/\/(earn|dashboard)(\/|$)/.test(new URL(entry).pathname)) throw Error('OPEN_EARN_PAGE_REQUIRED')
        const result = await execute({
            date,
            limit: opt.limit,
            read,
            now: today,
            pause: ms => pause(ms, abort.signal),
            click: async task => {
                guard(abort.signal)
                // The owned hidden page was verified at launch. Re-open the profile
                // only after navigation, not during the app's post-reward refresh.
                if (page.url() !== entry) {
                    phase = 'EARN_PAGE'
                    await page.goto(entry, { waitUntil: 'domcontentloaded', timeout: 15000 })
                    phase = 'ACCOUNT_CHECK'
                    await driver.verifyAccount(page, session.email)
                }
                guard(abort.signal)
                console.log(`尝试正常点击：${task.title}`)
                phase = 'TASK_CLICK'
                const monitor = await driver.clickTask(page, task)
                if (monitor) console.log(`运行监测：已阻止链接跳转 ${monitor.navigationSuppressed} 次；WebView 新页面 ${monitor.newPages}；官方 POST 响应 ${monitor.officialPostStatuses.join(',') || '暂未观察到'}；接下来核验官方积分。`)
            }
        })
        print(result.snapshot, date)
        console.log(
            `本次官方核验完成 ${result.outcomes.filter(o => o.status === 'verified').length} 项；剩余 ${result.pending} 项。`
        )
    } catch (error) {
        require('../diagnostics.cjs').write(`PC_FAILED phase=${phase} ${error.stack || error.message}`)
        console.error(`停止阶段：${phase}；错误类型：${error.name === 'TimeoutError' ? 'TIMEOUT' : /timeout|timed out/i.test(error.message) ? 'TIMEOUT' : 'CHECK_FAILED'}。`)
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
