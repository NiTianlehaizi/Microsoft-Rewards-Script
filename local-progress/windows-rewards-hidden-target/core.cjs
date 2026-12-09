'use strict'
const { day, num, validDate } = require('../model.cjs')

const isWindowsOffer = (id, date = day()) =>
    validDate(date) &&
    typeof id === 'string' &&
    new RegExp(`^WW_Moreactivities_RewardsApp_offer_${date.replaceAll('-', '')}_\\d+$`).test(id)

function tasks(snapshot, date = day()) {
    return [...new Map((snapshot.more || []).filter(p => isWindowsOffer(p.id, date)).map(p => [p.id, p])).values()]
}

function report(snapshot, date = day()) {
    const items = tasks(snapshot, date)
    const known =
        items.length > 0 &&
        items.every(p => typeof p.complete === 'boolean' && num(p.current) !== null && num(p.max) !== null)
    return {
        items,
        text: known
            ? `Windows 应用专属：${items.filter(p => p.complete).length}/${items.length}；积分 ${items.reduce((s, p) => s + p.current, 0)}/${items.reduce((s, p) => s + p.max, 0)}`
            : 'Windows 应用专属：未获取完整官方状态（不等于零项）'
    }
}

const cleanTitle = text =>
    String(text || '')
        .replace(/（仅限奖励应用）|\(Rewards app only\)/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
function selectCard(cards, task, { allowCompleted = false } = {}) {
    const title = cleanTitle(task.title)
    const identified = cards.filter(c => c.visible && c.ids.includes(task.id))
    const candidates = identified.length
        ? identified
        : cards.filter(c => c.visible && title && c.titles.some(t => cleanTitle(t) === title))
    if (candidates.length !== 1) throw new Error('CARD_NOT_UNIQUE')
    const c = candidates[0]
    if (c.disabled || c.locked) throw new Error('APP_CARD_LOCKED_OR_DISABLED')
    if (c.complete && !allowCompleted) throw new Error('APP_CARD_ALREADY_COMPLETE_REFRESH_REQUIRED')
    return c.index
}

// One genuine UI action per offer; never retry the action after an uncertain result.
async function execute({
    read,
    click,
    date = day(),
    limit = 1,
    now = day,
    verifyAttempts = 3,
    pause = ms => new Promise(r => setTimeout(r, ms))
}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 5) throw new Error('INVALID_LIMIT')
    let snapshot = await read()
    const initial = tasks(snapshot, date)
    if (!initial.length) throw new Error('NO_WINDOWS_TASK_DATA')
    if (initial.some(p => typeof p.complete !== 'boolean' || num(p.current) === null || !(p.max > 0)))
        throw new Error('UNKNOWN_TASK_STATE')
    const pending = initial.filter(p => !p.complete)
    const outcomes = []
    for (const task of pending.slice(0, limit)) {
        if (now() !== date) throw new Error('DATE_CHANGED')
        snapshot = await read()
        const current = tasks(snapshot, date).find(p => p.id === task.id)
        if (!current) throw new Error('TASK_DISAPPEARED')
        if (current.complete === true) {
            outcomes.push({ id: task.id, status: 'already-complete' })
            continue
        }
        if (current.complete !== false || num(current.current) === null || !(current.max > 0))
            throw new Error('UNKNOWN_TASK_STATE')
        await click(current) // A web-channel lock is NOT an App completion flag. Driver checks actual App card.
        let verified = false
        for (let i = 0; i < verifyAttempts; i++) {
            await pause(3000)
            if (now() !== date) throw new Error('DATE_CHANGED')
            snapshot = await read()
            const official = tasks(snapshot, date).find(p => p.id === task.id)
            if (
                official?.complete === true &&
                num(official.current) !== null &&
                official.max > 0 &&
                official.current >= official.max
            ) {
                outcomes.push({ id: task.id, status: 'verified', current: official.current, max: official.max })
                verified = true
                break
            }
        }
        if (!verified) throw new Error('OFFICIAL_COMPLETION_UNVERIFIED')
    }
    return { snapshot, outcomes, pending: tasks(snapshot, date).filter(p => p.complete !== true).length }
}
module.exports = { isWindowsOffer, tasks, report, cleanTitle, selectCard, execute }
