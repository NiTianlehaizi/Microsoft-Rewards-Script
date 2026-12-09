'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const m = require('./model.cjs')
const core = require('./windows-rewards/core.cjs')
const weeklyId = 'WW_pcparent_RewardsApp_weekly_Exclusive_Octw1_2026_punchcard'
const monthlyId = 'ENWW_pcparent_FY27_BingMonthlyPC_Oct_punchcard'
const monthlyTitle = '十月必看五大亮点：服饰、玩具、手机、超值优惠和AI设备'
const weeklyChild = (n, extra = {}) => ({
    id: `WW_pcchild${n}_urlreward_Tuesday_RewardsApp_weekly_Exclusive_Octw1_2026_punchcard`,
    questId: weeklyId,
    title: `周卡任务${n}`,
    href: 'https://www.bing.com/search?q=x',
    complete: false,
    locked: true,
    ...extra
})
const monthlyChild = (n, extra = {}) => ({
    id: `ENWW_pcchild${n}_urlreward_BingMonthlyPC_Oct_punchcard`,
    questId: monthlyId,
    title: `月卡任务${n}`,
    href: 'https://www.bing.com/search?q=x',
    complete: false,
    locked: false,
    ...extra
})
const earnValue = (extra = {}) => ({
    requestLanguage: 'zh-CN',
    observedAt: '2026-10-08T11:31:38.673Z',
    quests: [
        {
            id: weeklyId,
            title: '桌面奖励应用每周专属任务',
            titleSource: 'app',
            kind: 'weekly',
            source: 'app',
            children: 2,
            progress: { current: 4, max: 8 },
            progressBaseline: { current: 3, max: 8 }
        },
        {
            id: monthlyId,
            title: monthlyTitle,
            titleSource: 'app',
            kind: 'other',
            source: 'app',
            children: 0,
            progress: { current: 5, max: 5 },
            progressBaseline: { current: 5, max: 5 }
        }
    ],
    more: [weeklyChild(4), weeklyChild(5)],
    questSource: 'app',
    ...extra
})
const account = value => ({ label: 'test', sources: { earn: value } })

test('child ids resolve to their parent card without an explicit questId', () => {
    assert.equal(m.questIdForChild(weeklyChild(9).id, [{ id: weeklyId }]), weeklyId)
    assert.equal(m.questIdForChild(monthlyChild(9).id, [{ id: monthlyId }]), monthlyId)
    assert.equal(m.questKind(weeklyId), 'weekly')
    assert.equal(m.questKind(monthlyId), 'other')
})

test('a points badge glued to the progress text is not read as a huge completion count', () => {
    // 应用卡片上的积分徽章「50」与「5/5 个任务」在 innerText 里会粘成「505/5 个任务」
    assert.deepEqual(m.questProgressFromText('50\n5/5 个任务'), { current: 5, max: 5 })
    assert.deepEqual(m.questProgressFromText('十月必看…505/5 个任务'), { current: 5, max: 5 })
    assert.deepEqual(m.questProgressFromText('5010/20 任务'), { current: 10, max: 20 })
    assert.deepEqual(m.questProgressFromText('6/8 个任务'), { current: 6, max: 8 })
    assert.deepEqual(m.questProgressFromText('0/5 个任务'), { current: 0, max: 5 })
    assert.equal(m.questProgressFromText('没有进度文本'), null)
    assert.equal(m.questProgressFromText('12/0 个任务'), null)
    const info = m.appQuestCardInfo(
        [
            {
                ids: [],
                destination: null,
                ariaLabel: '',
                titles: ['到期日期 3周后\n十月必看五大亮点：服饰、玩具、手机、超值优惠和AI设备\n505/5 个任务\n50'],
                visible: true
            }
        ],
        [{ id: monthlyId, appTitle: monthlyTitle }]
    )
    assert.deepEqual(info, [
        {
            id: monthlyId,
            title: '十月必看五大亮点：服饰、玩具、手机、超值优惠和AI设备',
            progress: { current: 5, max: 5 }
        }
    ])
})

test('every punch card reports its own completion, unlocked and locked counts', () => {
    const view = m.compactView(account(earnValue()), '2026-10-08')
    assert.deepEqual(
        view.windows.quests.map(q => q.id),
        [weeklyId, monthlyId]
    )
    const [weekly, monthly] = view.windows.quests
    assert.deepEqual(weekly.progress, { current: 4, max: 8 })
    assert.equal(weekly.unlocked.length, 0)
    assert.equal(weekly.locked.length, 2)
    assert.deepEqual(monthly.progress, { current: 5, max: 5 })
    const text = m.summary({ date: '2026-10-08', accounts: [account(earnValue())] })
    assert.match(text, /Windows Rewards App 任务：每周任务 4\/8 项，今日可做 1\/1 项，待解锁 2 项/)
    assert.match(text, new RegExp(`Windows Rewards App 任务：${monthlyTitle} 5/5 项，今日可做 0/0 项`))
    // 今天没有遗留可做项 → 绿；今天还有可做项 → 红；完成数没读到 → 黄
    const colored = m.summary({ date: '2026-10-08', accounts: [account(earnValue())] }, { color: true })
    assert.match(colored, /\x1b\[92mWindows Rewards App 任务：每周任务 4\/8 项，今日可做 1\/1 项/)
    assert.match(colored, new RegExp(`\\x1b\\[92mWindows Rewards App 任务：${monthlyTitle} 5/5 项`))
    const pendingToday = earnValue({
        quests: [
            {
                id: weeklyId,
                title: '桌面奖励应用每周专属任务',
                kind: 'weekly',
                source: 'app',
                children: 1,
                progress: { current: 4, max: 8 },
                progressBaseline: { current: 4, max: 8 }
            }
        ],
        more: [{ ...weeklyChild(6), id: 'WW_pcchild6_urlreward_Thursday_RewardsApp_weekly_Exclusive_Octw1_2026_punchcard', locked: false }]
    })
    assert.match(
        m.summary({ date: '2026-10-08', accounts: [account(pendingToday)] }, { color: true }),
        /\x1b\[91mWindows Rewards App 任务：每周任务 4\/8 项，今日可做 0\/1 项/
    )
})

test('today counts come from the day baseline for every card shape', () => {
    const card = (children, progress, baseline) => ({
        id: weeklyId,
        kind: 'weekly',
        children,
        progress,
        progressBaseline: baseline
    })
    const sunday = { ...weeklyChild(1), id: 'WW_pcchild1_urlreward_Sunday_RewardsApp_weekly_Exclusive_Octw1_2026_punchcard', locked: false }
    // 当天还没有完成（基线 = 当前）：今天 0 项完成，现在有 1 项可做
    assert.deepEqual(m.todayCardProgress(card([sunday], { current: 3, max: 8 }, { current: 3, max: 8 })), {
        done: 0,
        unlocked: 1,
        basis: 'baseline'
    })
    // 今天做掉 1 项、且没剩可做项 → 1/1
    assert.deepEqual(m.todayCardProgress(card([weeklyChild(4)], { current: 4, max: 8 }, { current: 3, max: 8 })), {
        done: 1,
        unlocked: 1,
        basis: 'baseline'
    })
    // 同一天补做两项（10-13 实测：周一那项到周二才可做，2/8 → 4/8）→ 2/2
    assert.deepEqual(m.todayCardProgress(card([weeklyChild(6)], { current: 4, max: 8 }, { current: 2, max: 8 })), {
        done: 2,
        unlocked: 2,
        basis: 'baseline'
    })
    // 没有基线（web 预览 / 完成数读不到）→ 只报现在能做的项，不猜今天做了几项
    assert.deepEqual(m.todayCardProgress(card([sunday], { current: 3, max: 8 }, null)), {
        done: 0,
        unlocked: 1,
        basis: 'no-baseline'
    })
    // 坏基线（505/5 那种解析事故）不参与计算
    assert.deepEqual(m.todayCardProgress(card([], { current: 5, max: 5 }, { current: 505, max: 5 })), {
        done: 0,
        unlocked: 0,
        basis: 'no-baseline'
    })
    // 月卡同样走基线
    const monthly = { id: monthlyId, kind: 'other', children: [], progress: { current: 5, max: 5 }, progressBaseline: { current: 4, max: 5 } }
    assert.deepEqual(m.todayCardProgress(monthly), { done: 1, unlocked: 1, basis: 'baseline' })
    assert.equal(m.todayCardProgress({ id: monthlyId, kind: 'other', children: [] }).basis, 'no-baseline')
})

// 2026-10-11 ~ 10-13 的真实读数（应用侧快照）：周一的项当天没放飞，用户在周二把周一+周二一起做了。
test('real 10-11/10-12/10-13 readings: 1/1, then 0/0, then 2/2 after catching up a missed day', () => {
    const octw2 = 'WW_pcparent_RewardsApp_weekly_Exclusive_Octw2_2026_punchcard'
    const child = (n, weekday) => ({
        id: `WW_pcchild${n}_urlreward_${weekday}_RewardsApp_weekly_Exclusive_Octw2_2026_punchcard`,
        title: `${weekday} task`,
        complete: false,
        locked: true
    })
    // 10-11（周日）：基线 1/8 → 完成 Sunday 那项（已在清单里消失），其余 6 项锁定
    const sunday = {
        id: octw2,
        kind: 'weekly',
        progress: { current: 2, max: 8 },
        progressBaseline: { current: 1, max: 8 },
        children: [child(3, 'Monday'), child(4, 'Tuesday'), child(5, 'Wednesday'), child(6, 'Thursday'), child(7, 'Friday'), child(8, 'Saturday')]
    }
    assert.deepEqual(m.todayCardProgress(sunday), { done: 1, unlocked: 1, basis: 'baseline' })
    // 10-12（周一）：基线 2/8、完成数没动；Monday 项在清单里但锁定 → 今天 0 项可做（旧口径会误报 0/1）
    const monday = { ...sunday, progressBaseline: { current: 2, max: 8 } }
    assert.deepEqual(m.todayCardProgress(monday), { done: 0, unlocked: 0, basis: 'baseline' })
    // 10-13（周二）：基线 2/8 → 4/8，Monday 与 Tuesday 都已消失 → 今天实际完成 2 项
    const tuesday = {
        id: octw2,
        kind: 'weekly',
        progress: { current: 4, max: 8 },
        progressBaseline: { current: 2, max: 8 },
        children: [child(5, 'Wednesday'), child(6, 'Thursday'), child(7, 'Friday'), child(8, 'Saturday')]
    }
    assert.deepEqual(m.todayCardProgress(tuesday), { done: 2, unlocked: 2, basis: 'baseline' })
    const text = m.summary({
        date: '2026-10-13',
        accounts: [
            {
                label: 'test',
                sources: {
                    earn: {
                        requestLanguage: 'zh-CN',
                        observedAt: '2026-10-13T10:40:36Z',
                        quests: [tuesday],
                        more: tuesday.children,
                        questSource: 'app'
                    }
                }
            }
        ]
    })
    assert.match(text, /每周任务 4\/8 项，今日可做 2\/2 项，待解锁 4 项/)
})

test('a card whose completion text could not be read never reports a fake fraction', () => {
    const value = earnValue({
        quests: [
            {
                id: weeklyId,
                title: '桌面奖励应用每周专属任务',
                kind: 'weekly',
                source: 'app',
                children: null,
                progress: null
            }
        ],
        more: [weeklyChild(4), weeklyChild(5)]
    })
    const text = m.summary({ date: '2026-10-08', accounts: [account(value)] })
    assert.match(text, /每周任务 完成数未读取（今日可见 2 项），今日可做 0\/0 项，待解锁 2 项/)
    assert.doesNotMatch(text, /每周任务 0\/2/)
    assert.match(
        m.summary({ date: '2026-10-08', accounts: [account(value)] }, { color: true }),
        /\x1b\[93mWindows Rewards App 任务：每周任务 完成数未读取/
    )
})

test('a later web refresh keeps every card the App read, not only the first', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-cards-preserve-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const email = 'alpha@example.test'
    m.saveObservation(email, 'earn', earnValue(), dir)
    const webValue = {
        requestLanguage: 'zh-CN',
        quests: [
            { id: weeklyId, title: '桌面奖励应用每周专属任务', titleSource: 'web-index', kind: 'weekly', source: 'web', children: 8, progress: null },
            { id: monthlyId, title: '日常任务', titleSource: 'web-index', kind: 'other', source: 'web', children: 5, progress: null }
        ],
        more: [weeklyChild(4, { locked: false }), monthlyChild(1)],
        questSource: 'web'
    }
    const merged = m.preserveAppQuestChildren(email, webValue, dir)
    assert.equal(merged.questSource, 'app')
    assert.equal(merged.quests.find(q => q.id === monthlyId).source, 'app')
    assert.deepEqual(merged.quests.find(q => q.id === monthlyId).progress, { current: 5, max: 5 })
    // 新进程启动时要能读回当天已保存的应用侧观测（否则基线会被重新播种）
    const stored = m.readObservation(email, 'earn', dir)
    assert.equal(stored.quests.find(q => q.id === monthlyId).progressBaseline.current, 5)
    assert.equal(m.readObservation(email, 'flyout', dir), null)
    assert.equal(m.readObservation(email, 'earn', dir, new Date('2000-01-01T12:00:00')), null)
    // 应用侧读过的两张卡都以应用侧子项为准：月卡应用侧此前读到 0 项，不把 web 结构混回去
    assert.deepEqual(
        merged.more.map(p => p.id),
        [weeklyChild(4).id, weeklyChild(5).id]
    )
    assert.equal(merged.more.find(p => p.id === weeklyChild(4).id).locked, true)
    // 当日基线不能被 web 刷新抹掉，否则「今日可做 x/y」会退化成 0/0
    assert.deepEqual(merged.quests.find(q => q.id === monthlyId).progressBaseline, { current: 5, max: 5 })
    // 应用内卡名也不能被 web 索引名（“日常任务”）刷回去
    const monthlyCard = merged.quests.find(q => q.id === monthlyId)
    assert.equal(monthlyCard.title, monthlyTitle)
    assert.equal(monthlyCard.titleSource, 'app')
    assert.deepEqual(monthlyCard.progress, { current: 5, max: 5 })
    assert.equal(
        m.compactView({ label: 'test', sources: { earn: { ...merged, observedAt: '2026-10-08T01:00:00Z' } } }, '2026-10-08')
            .windows.quests.find(q => q.id === monthlyId).today.basis,
        'baseline'
    )
})

test('campaign cards join the Windows rerun channel now that the module clicks them', () => {
    const { state } = require('./auto-retry.cjs')
    const value = earnValue({
        quests: [{ id: monthlyId, title: monthlyTitle, kind: 'other', source: 'app', children: 1, progress: null }],
        more: [monthlyChild(1)]
    })
    const next = state({ date: '2026-10-08', accounts: [{ id: 'test', ...account(value) }] }, new Date('2026-10-08T18:00:00'))
    assert.equal(next.channels.windows, true)
    assert.ok(next.reasons.includes('任务积分未满'))
})

test('the App task list text supplies each card name and completion count', () => {
    const cards = [
        {
            ids: [],
            destination: `https://rewards.bing.com/earn/quest/${weeklyId}`,
            ariaLabel: '',
            titles: ['桌面奖励应用每周专属任务', '4/8 任务', '到期日期 3 天后'],
            visible: true
        },
        {
            ids: [],
            destination: `https://rewards.bing.com/earn/quest/${monthlyId}`,
            ariaLabel: '',
            titles: [monthlyTitle, '5/5 个任务', '到期日期 3 周后', '50'],
            visible: true
        }
    ]
    const info = m.appQuestCardInfo(cards, [{ id: weeklyId }, { id: monthlyId }])
    assert.deepEqual(
        info.map(card => [card.id, card.title, card.progress.current, card.progress.max]),
        [
            [weeklyId, '桌面奖励应用每周专属任务', 4, 8],
            [monthlyId, monthlyTitle, 5, 5]
        ]
    )
    // The App renders a card anchor's innerText as one multi-line blob.
    const blob = m.appQuestCardInfo(
        [
            {
                ids: [],
                destination: `https://rewards.bing.com/earn/quest/${weeklyId}`,
                ariaLabel: '',
                titles: ['桌面奖励应用每周专属任务\n4/8 任务\n到期日期 3 天后'],
                visible: true
            }
        ],
        [{ id: weeklyId }]
    )
    assert.deepEqual(blob, [{ id: weeklyId, title: '桌面奖励应用每周专属任务', progress: { current: 4, max: 8 } }])
})

test('locked children are never queued for clicking, on either card', () => {
    const snapshot = {
        quests: [
            { id: weeklyId, kind: 'weekly', children: 1 },
            { id: monthlyId, kind: 'other', children: 2 }
        ],
        more: [weeklyChild(4), monthlyChild(1), monthlyChild(2, { locked: true })]
    }
    assert.deepEqual(
        core.questPending(snapshot, { questId: monthlyId }).map(p => p.id),
        [monthlyChild(1).id]
    )
    assert.equal(core.questPending(snapshot, { questId: weeklyId }).length, 0)
    assert.equal(core.questReport(snapshot, { questId: weeklyId }).locked.length, 1)
    assert.equal(core.questReport(snapshot, { questId: monthlyId }).children.length, 2)
    // The CLI prints and the run loop iterate the card list core returns.
    assert.deepEqual(
        core.quests(snapshot).map(card => card.id),
        [weeklyId, monthlyId]
    )
})
