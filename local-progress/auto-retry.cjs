'use strict'
const { compactView, isQuestChild, questClickable } = require('./model.cjs')
function state(data, now = new Date(), windowsOnly = false, _extra = null, channelResults = {}) {
    const reasons = [], blocked = [], progress = []
    const workAssessment = require('./retry-work.cjs').evaluate(data)
    const incomplete = q => q && q.current !== null && q.max > 0 && q.current < q.max && q.complete !== true
    // Which stage buckets still have work: "web" maps to the upstream web/mobile stage,
    // "windows" to the PC Rewards App stage. Query failures (blocked) are deliberately
    // not counted as unfinished work here.
    const channels = { web: false, windows: false }
    for (const account of data.accounts) {
        const v = compactView(account, data.date)
        const groups = windowsOnly ? [v.windows] : [v.daily, v.more, v.windows]
        const quotas = windowsOnly ? [] : [v.search, v.reading, v.mobile]
        // Weekly quest children carry no per-child point values; an actionable (unlocked)
        // unfinished item means remaining work even when the group's points are unknown.
        // Locked items belong to later days of the schedule and never force a rerun.
        const groupUnfinished = g => {
            if(g.readStatus && g.readStatus!=='fresh')return false
            if (g === v.windows && v.windows.run?.status === 'failed' && v.windows.run.retryable === false) return false
            const actionable = g.items.filter(p => p.locked !== true &&
                (g !== v.windows || !isQuestChild(p) || questClickable(p)))
            return (
                actionable.length > 0 &&
                !actionable.every(p => p.complete === true) &&
                (incomplete(g.points) || actionable.some(p => p.complete === false))
            )
        }
        if (!windowsOnly && ([v.daily, v.more].some(groupUnfinished) || quotas.some(incomplete) || v.streaks.some(s => s.complete === false))) {
            channels.web = true
        }
        if (groupUnfinished(v.windows)) channels.windows = true
        if (groups.some(groupUnfinished) || quotas.some(incomplete)) reasons.push('任务积分未满')
        if (!windowsOnly && v.streaks.some(s => s.complete === false)) reasons.push('今日打卡未完成')
        // An empty list only means unfinished work when the official list was actually read.
        // An unreadable list is a query failure and must not cost another full round.
        if (!v.windows.items.length && !v.windows.quests.length && v.windows.catalog?.readStatus !== 'fresh' &&
            !(v.windows.run?.status === 'failed' && v.windows.run.retryable === false) && now.getHours() >= 16) {
            if (v.windows.source) { reasons.push('16:00 后仍未查询到 Windows 任务'); channels.windows = true }
            else blocked.push('Windows 官方清单未能读取（查询失败，不等于当日无任务）')
        }
        if (v.windows.run?.status === 'failed') {
            if (v.windows.run.retryable !== false) {
                channels.windows = true
                reasons.push('Windows 通道读取或执行失败：' + v.windows.run.errorCode)
            } else blocked.push('Windows 通道需人工处理：' + v.windows.run.errorCode)
        }
        progress.push([account.id, v.balance, ...groups.map(g => g.points?.current ?? null), ...quotas.map(q => q?.current ?? null), ...v.streaks.map(s => s.complete),
            v.windows.quests.map(q => [q.id, q.progress?.current ?? null, q.readStatus, q.children.map(p => [p.id, p.complete, p.locked])]).sort((a,b) => a[0].localeCompare(b[0])),
            v.windows.run?.status, v.windows.run?.errorCode])
    }
    if(!windowsOnly && workAssessment.executable) { channels.web=true; reasons.push('任务积分未满') }
    if(!windowsOnly)blocked.push(...workAssessment.unknown)
    for (const channel of ['web', 'windows']) {
        const result = channelResults[channel]
        if (!result?.code || (windowsOnly && channel === 'web')) continue
        if (channel === 'web') {
            const work = require('./retry-work.cjs').evaluate(data)
            if (work.executable) { channels.web = true; reasons.push('网页具体任务仍未完成') }
            else { channels.web = false; blocked.push(...(work.unknown.length ? work.unknown : ['网页通道结果待核验；无明确待执行项，不重跑完整流程'])) }
            continue
        }
        if (result.retryable !== false) {
            channels[channel] = true
            reasons.push((channel === 'windows' ? 'Windows' : '网页') + '通道上次执行失败')
        } else blocked.push((channel === 'windows' ? 'Windows' : '网页') + '通道失败，需人工处理')
    }
    return {
        reasons: [...new Set(reasons)],
        blocked: [...new Set(blocked)],
        channels,
        fingerprint: JSON.stringify([progress, channelResults, require('./retry-work.cjs').evaluate(data).fingerprint])
    }
}
function decision({ round, code, aborted, sameDay, next, previous }) {
    if (aborted || !sameDay || [124,125,130].includes(code)) return 'stopped'
    if (!next.reasons.length) return 'complete'
    if (next.fingerprint === previous) return 'no-progress'
    if (round >= 3) return 'limit'
    return 'retry'
}
// Narrow the next round to the stages that still have work, so one unfinished item no longer
// repeats everything else.
function rerunScope(args, next) {
    if (args.includes('--windows-only')) return args
    const base = args.filter(arg => !['--windows-only', '--web-only'].includes(arg))
    const channels = next?.channels || {}
    const both = channels.web === true && channels.windows === true
    if (both) return base
    const scopes = [channels.windows === true ? '--windows-only' : null, channels.web === true ? '--web-only' : null].filter(Boolean)
    return [...base, ...scopes]
}
module.exports = { state, decision, rerunScope }
