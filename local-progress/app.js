'use strict'
const $ = id => document.getElementById(id)
const esc = v =>
    String(v ?? '').replace(
        /[&<>"']/g,
        c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    )
const frac = q => (q && q.current !== null && q.max !== null ? `${q.current}/${q.max}` : '未获取')
const clock = t => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '没有快照')
const date = d =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
let data = null,
    autoDate = true,
    busy = false
$('date').value = date(new Date())
const bar = q =>
    q && q.max > 0 && q.current !== null
        ? `<progress value="${Math.max(0, Math.min(q.max, q.current))}" max="${q.max}" aria-label="积分完成进度"></progress>`
        : ''
const card = (title, value, caption, q) =>
    `<article class="card"><h3>${esc(title)}</h3><div class="value">${esc(value)}</div>${bar(q)}<small>${esc(caption)}</small></article>`
const supportedQuest = p => /^https:\/\/www\.bing\.com\/(?:search|apps\/wallpaper\/themes\/halloween|tools\/ai\/halloween)(?:\?|$)/.test(p.href || '')
const safeManualUrl = p => {
    if (p?.href) {
        try {
            const u = new URL(p.href)
            const host = u.hostname.toLowerCase()
            if (u.protocol === 'https:' && !u.username && !u.password && (host === 'bing.com' || host.endsWith('.bing.com') || host === 'microsoft.com' || host.endsWith('.microsoft.com'))) return u.href
        } catch {}
    }
    return p?.questId && /^[A-Za-z0-9_-]+$/.test(p.questId) ? `https://rewards.bing.com/earn/quest/${p.questId}` : null
}
const manualActions = p => {
    if (!(p?.questId && !supportedQuest(p) && p.complete !== true && !p.locked && !p.manualReason && p.appSource !== 'web' && !['failed', 'stale'].includes(p.appReadStatus))) return ''
    const direct = safeManualUrl(p)
    return `<div class="actions"><a class="action-link" href="ms-rewards://">打开 Rewards 应用</a>${direct ? `<a class="action-link" href="${esc(direct)}" target="_blank" rel="noopener noreferrer">打开任务页</a>` : ''}</div>`
}
const status = p => (p.appSource === 'web' ? '应用状态未核验（web 预览）' : ['failed','stale'].includes(p.appReadStatus) ? '上次未完成，本次待核验' : p.complete === true ? '已完成' : p.locked ? '待解锁' : p.manualReason ? p.manualReason : p.questId && !supportedQuest(p) ? '需在应用内手动处理' : p.complete === false ? '未完成' : '状态未知')
function rows(items) {
    return items?.length
        ? items
              .map(
                  p =>
                      `<div class="row"><div><b>${esc(p.title || '未命名活动')}</b>${p.questId ? '' : `<div class="detail">${esc(frac(p))}</div>`}${manualActions(p)}</div><div class="status ${p.complete ? 'done' : 'pending'}">${esc(status(p))}</div></div>`
              )
              .join('')
        : '<div class="empty">没有获取到项目清单。不会据此判断“全部完成”。</div>'
}
// One row per punch card: the weekly card and campaign cards such as the monthly card each show
// their own completion count, the items unlocked and still unfinished, and the locked ones.
function cardRows(windows) {
    const cards = windows?.quests || []
    const issues = [
        ...(windows.run?.status === 'failed' ? [`Windows 通道失败：${windows.run.errorCode}`] : []),
        ...(windows.catalog?.readStatus === 'failed' ? [`任务目录读取失败：${windows.catalog.errorCode || '未知原因'}`] : []),
        ...(windows.catalog?.unresolved || []).map(c => `${c.title}：读取失败（${c.errorCode}）`)
    ].map(text => `<div class="notice">${esc(text)}</div>`).join('')
    return issues + cards
        .map(q => {
            const counted = q.progress && q.progress.max > 0 && q.progress.current !== null
            const unread = ['failed', 'stale'].includes(q.readStatus) || q.source === 'web'
            const complete = !unread && counted && q.progress.current >= q.progress.max
            const state = unread ? (q.readStatus === 'failed' ? '本次读取失败' : '保留读数 / 待核实') : complete
                ? '已完成'
                : q.deferred?.length && !q.pending?.length && !q.manual?.length
                  ? '跨日进行中'
                : q.manual?.length && !q.pending?.length
                  ? `需手动处理 ${q.manual.length} 项`
                : q.unlocked?.length
                  ? `今日可做 ${q.unlocked.length} 项`
                  : counted
                    ? '今日无可做项'
                    : '完成数未读取'
            const counts = [
                counted ? `已完成 ${q.progress.current}/${q.progress.max}` : null,
                q.today ? unread && !counted ? '今日可做：未读取' : `今日可做 ${q.today.done}/${q.today.unlocked} 项` : null,
                q.locked?.length ? `待解锁 ${q.locked.length} 项` : null,
                q.manual?.length ? `需在应用内手动处理 ${q.manual.length} 项` : null,
                q.deferred?.length ? `跨日进行中 ${q.deferred.length} 项` : null,
                q.source === 'web' ? 'web 预览，以应用内为准' : null,
                q.readError || null,
                q.observedAt ? `应用数据：${clock(q.observedAt)}` : null
            ].filter(Boolean)
            return `<div class="row"><div><b>${esc(q.title || q.id)}</b><div class="detail">${esc(counts.join(' · ') || '官方计数未读取')}</div></div><div class="status ${complete ? 'done' : 'pending'}">${esc(state)}</div></div>`
        })
        .join('')
}
function render() {
    const a = data.accounts.find(x => x.id === $('account').value) || data.accounts[0]
    if (!a) {
        $('content').innerHTML =
            '<div class="empty">这一天还没有数据。可以查询今天的官方进度；旧日期需要当时保存的日志或快照。</div>'
        return
    }
    const v = a.view
    const windows = v.windows || { items: [], count: null, points: null }
    const windowsCaption = windows.quests?.length
        ? `${windows.quests.length} 张任务卡${windows.catalog?.unresolved?.length ? ` · ${windows.catalog.unresolved.length} 张未识别` : ''}`
        : `${frac(windows.count)} 项 · 积分 ${frac(windows.points)}`
    const pending = [...v.daily.items, ...v.more.items, ...windows.items].filter(p => p.complete !== true)
    const sources = { web: '网页', flyout: 'Bing 面板', app: 'App', appAndroid: 'Android App', earn: 'Rewards App 任务目录' }
    const groupNote = g => g.emptyConfirmed ? '官方清单已读取，今日无可执行项' : `${sources[g.source] || '来源未获取'} · 积分 ${frac(g.points)}${g.readStatus && g.readStatus!=='fresh'?' · 本次待核验':''}`
    const earlier = v.oldestAt && Date.parse(v.updatedAt) - Date.parse(v.oldestAt) > 60000
    $('content').innerHTML =
        `<p class="detail">快照更新：${esc(clock(v.updatedAt))}${earlier ? `；部分数据来自 ${esc(clock(v.oldestAt))}` : ''}</p>
    ${Object.values(v.execution?.tasks || {}).filter(t=>['unknown','failed','running'].includes(t.status)).map(t=>`<p class="notice">${esc(t.title || '网页/移动端任务')}：结果待核验（${esc(t.errorCode || '尚未确认')}）；未重复执行已完成项</p>`).join('')}
    <div class="cards">${card('当前积分', v.balance ?? '未获取', '账户余额')}${card('搜索', frac(v.search), 'PC / Edge 积分池', v.search)}${card('阅读', frac(v.reading), 'App 官方快照', v.reading)}${card('每日任务', frac(v.daily.count), groupNote(v.daily), v.daily.count)}</div>
    <section class="panel"><div class="row"><b>更多活动</b><span>${esc(frac(v.more.count))} 项 · ${esc(groupNote(v.more))}</span></div>${v.mobile ? `<div class="row"><b>移动搜索独立积分池</b><span>${esc(frac(v.mobile))}</span></div>` : ''}</section>
    <section class="panel"><div class="row"><b>Rewards App（Windows 专属）</b><span>${esc(windowsCaption)}</span></div>${cardRows(windows)}${rows(windows.items)}</section>
    <section class="panel"><h2>连续打卡</h2><p>连续 <b>${esc(v.streakDays ?? '未获取')}</b> 天 · 拼图 <b>${esc(frac(v.puzzle))}</b></p>${v.streaks.length ? v.streaks.map(s => `<div class="row"><b>${esc(s.title)}</b><span>${esc(frac(s))} 天；今天${s.complete === true ? '已完成' : s.complete === false ? '未完成' : '未知'}</span></div>`).join('') : '<div class="empty">未获取官方连续打卡数据</div>'}</section>
    ${pending.length ? `<section class="panel"><h2>待完成 / 待核实</h2>${rows(pending)}</section>` : ''}
    ${!v.reading ? '<p class="notice">阅读进度未获取；请用 run-with-progress.bat 正常运行后查询。</p>' : ''}
    <details class="panel"><summary>查看活动明细</summary><h3>每日任务 · ${esc(groupNote(v.daily))}</h3>${rows(v.daily.items)}<h3>更多活动 · ${esc(groupNote(v.more))}</h3>${rows(v.more.items)}</details>
    <details class="panel"><summary>查看数据来源与诊断</summary><p class="detail">按任务编号去重，隐藏锁定项和其他日期任务；同名但编号不同的任务保留。每日任务与更多活动各使用一份最新可用清单，不跨渠道相加。</p>${Object.entries(
        a.sources
    )
        .map(
            ([key, s]) =>
                `<div class="row"><b>${esc(sources[key] || key)}</b><span>${esc(clock(s.observedAt))}</span></div>`
        )
        .join(
            ''
        )}${a.log ? `<p class="detail">日志补充：确认获分阅读 ${esc(a.log.reading.confirmedArticles)} 篇，观察到 +${esc(a.log.reading.observedPoints)} 积分。仅为部分记录，不是官方全天总量。</p>` : ''}</details>`
}
async function load() {
    const selected = $('account').value
    const r = await fetch('/api/progress?date=' + encodeURIComponent($('date').value))
    if (!r.ok) throw new Error('读取失败')
    data = await r.json()
    $('account').innerHTML = data.accounts.map(a => `<option value="${esc(a.id)}">${esc(a.label)}</option>`).join('')
    if (data.accounts.some(a => a.id === selected)) $('account').value = selected
    render()
    $('message').textContent = data.issues.length ? data.issues.join('\n') : '本地记录已读取；请留意每项快照时间。'
}
async function safeLoad() {
    try {
        await load()
    } catch {
        $('message').textContent = '本地服务不可用或日期无效。请检查进度页面服务窗口。'
    }
}
$('load').onclick = safeLoad
$('account').onchange = render
$('date').onchange = () => {
    autoDate = false
    safeLoad()
}
$('refresh').onclick = async () => {
    if (busy) return
    busy = true
    $('refresh').disabled = true
    $('message').textContent = '正在只读查询微软进度…'
    try {
        const r = await fetch('/api/refresh', { method: 'POST', headers: { 'X-Progress-Request': '1' } })
        const v = await r.json()
        if (!r.ok) throw new Error(v.error || '查询失败')
        $('date').value = date(new Date())
        autoDate = true
        await load()
        const bad = v.results.filter(x => !x.ok)
        $('message').textContent = bad.length
            ? '部分查询未成功，保留已有快照：' + bad.map(x => (x.source || '会话') + ' ' + x.code).join('；')
            : '官方网页进度已更新。阅读及 App 活动在 run-with-progress.bat 正常运行结束后采集。'
    } catch (e) {
        $('message').textContent = e.message
    } finally {
        busy = false
        $('refresh').disabled = false
    }
}
setInterval(() => {
    if (busy) return
    if (autoDate) $('date').value = date(new Date())
    safeLoad()
}, 30000)
safeLoad()
