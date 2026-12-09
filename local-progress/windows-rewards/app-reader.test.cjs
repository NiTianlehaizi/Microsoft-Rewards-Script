'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const m = require('../model.cjs')
const d = require('./driver.cjs')
const { AppReader, catalogFromCards, cardObservation, cardFailure, verifyWithRecovery } = require('./app-reader.cjs')
const push = value => `<script>self.__next_f.push([1,${JSON.stringify('7:' + JSON.stringify(value))}])</script>`
const url = id => 'https://rewards.bing.com/earn/quest/' + id
const element = (id, title, progress = '0/1') => ({ destination: id ? url(id) : null,
    ids: [], visible: true, titles: [`到期日期 2周后\n${title}\n${progress} 个任务`] })

test('the combined entry delegates quests while the standalone upstream entry preserves its behavior', () => {
    const { upstreamEnv } = require('../cli.cjs')
    assert.equal(upstreamEnv('run-collect', {}).REWARDS_WINDOWS_QUEST_OWNER, 'app')
    assert.equal(upstreamEnv('run', {}).REWARDS_WINDOWS_QUEST_OWNER, undefined)
    assert.equal(upstreamEnv('run-collect', { CUSTOM_SETTING: 'keep' }).CUSTOM_SETTING, 'keep')
})

test('combined-flow capture disables upstream quest reporting without changing saved config or other workers', async t => {
    const originalEnv = process.env.REWARDS_WINDOWS_QUEST_OWNER
    process.env.REWARDS_WINDOWS_QUEST_OWNER = 'app'
    t.after(() => { if (originalEnv === undefined) delete process.env.REWARDS_WINDOWS_QUEST_OWNER; else process.env.REWARDS_WINDOWS_QUEST_OWNER = originalEnv })
    const config = { workers: { doPunchCards: true, doDailySet: true, doAppPromotions: true } }
    let calls = 0
    class Bot { constructor() { this.config = config } async Main() {
        calls++
        assert.equal(this.config.workers.doPunchCards, false)
        assert.equal(this.config.workers.doDailySet, true)
        assert.equal(this.config.workers.doAppPromotions, true)
        assert.equal(config.workers.doPunchCards, true)
        return 'original-result'
    } }
    require('../capture.cjs').wrapMain(Bot.prototype, async () => [])
    const bot = new Bot()
    assert.equal(await bot.Main({}), 'original-result')
    assert.equal(bot.config, config)
    assert.equal(calls, 1)
})

test('quest delegation restores config on upstream failure and fails closed if its configuration changed', async t => {
    const originalEnv = process.env.REWARDS_WINDOWS_QUEST_OWNER
    process.env.REWARDS_WINDOWS_QUEST_OWNER = 'app'
    t.after(() => { if (originalEnv === undefined) delete process.env.REWARDS_WINDOWS_QUEST_OWNER; else process.env.REWARDS_WINDOWS_QUEST_OWNER = originalEnv })
    class Bot { async Main() { throw Error('original-failure') } }
    require('../capture.cjs').wrapMain(Bot.prototype, async () => [])
    const bot = new Bot(), config = { workers: { doPunchCards: true } }
    bot.config = config
    await assert.rejects(bot.Main({}), /original-failure/)
    assert.equal(bot.config, config)
    delete bot.config
    await assert.rejects(bot.Main({}), /UPSTREAM_WINDOWS_TASK_HANDOFF_UNAVAILABLE/)
})

async function fixture(t, count = 3) {
    const { chromium } = require('patchright')
    if (!fs.existsSync(chromium.executablePath())) { t.skip('Installed Chromium unavailable'); return null }
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext()
    const states = Array.from({ length: count }, (_, i) => ({ id: 'season-' + i, title: '活动 ' + i,
        current: i === 0 ? 0 : 1, broken: false }))
    const requests = [], clicks = []
    const profile = '<button aria-label="查看个人资料" onclick="document.querySelector(\'dialog\').showModal()">资料</button><dialog>alpha@example.test</dialog>'
    await context.route('**/*', async route => {
        const request = route.request(), u = new URL(request.url())
        if (u.hostname !== 'rewards.bing.com') return route.abort()
        requests.push(u.pathname)
        if (u.pathname.startsWith('/fixture/complete/')) {
            const id = u.pathname.split('/').at(-1), state = states.find(q => q.id === id)
            clicks.push(id); if(!state.noChange)state.current = 1
            return route.fulfill({ contentType: 'application/json', body: '{}' })
        }
        if (u.pathname === '/earn') return route.fulfill({ contentType: 'text/html', body:
            '<!doctype html><meta charset="utf-8">' + profile + '<h1>任务</h1>' + states.map(q =>
                `<a href="/earn/quest/${q.id}">到期日期 2周后<h2>${q.title}</h2><span>${q.current}/1 个任务</span></a>`).join('') +
            push(states.map(q => ({ href: '/earn/quest/' + q.id, alt: q.title }))) })
        const state = states.find(q => u.pathname === '/earn/quest/' + q.id)
        if (!state) return route.abort()
        const child = { offerId: 'activity-' + state.id, ariaLabel: '奖励, 任务 ' + state.id,
            href: state.href || 'https://www.bing.com/search?q=fixture', isCompleted: false, isLocked: false }
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' + profile +
            `<h1>${state.title}</h1><p>状态 ${state.current}/1 个任务</p>` +
            (!state.current ? `<section><h3>任务 ${state.id}</h3><p>${state.description || ''}</p><a aria-label="10 分, 任务 ${state.id}" href="${child.href}" onclick="event.preventDefault();fetch('/fixture/complete/${state.id}',{method:'POST'})">10 分</a></section>` : '') +
            push({ children: state.children || (!state.current && !state.broken ? [child] : []) }) })
    })
    const page = await context.newPage()
    await page.goto('https://rewards.bing.com/earn')
    return { page, states, requests, clicks }
}

test('catalog includes App-only, unfamiliar and more than five card IDs, without assigning an unknown card', () => {
    const elements = Array.from({ length: 7 }, (_, i) => element('season-' + i, '活动 ' + i))
    elements.push(element(null, '陌生活动'))
    const found = catalogFromCards(elements, [{ id: 'web-only-monthly', title: '旧月卡' }])
    assert.equal(found.cards.length, 7)
    assert.deepEqual(found.unresolved, [{ title: '陌生活动', errorCode: 'APP_CARD_ID_UNAVAILABLE' }])
    assert.ok(!found.cards.some(c => c.id === 'web-only-monthly'))
    assert.deepEqual(m.appQuestCardInfo([element(null, 'Halloween')], [{ id: 'monthly' }]), [])
    assert.deepEqual(m.appQuestCardInfo([element(null, '同名活动')], [{ id: 'first', title: '同名活动' }, { id: 'second', title: '同名活动' }]), [])
})

test('quest discovery and child ownership do not require historic ID markers', () => {
    const html = push([{ href: '/earn/quest/autumn-2026', alt: '秋日活动' }])
    assert.equal(m.questAnchors(html)[0].id, 'autumn-2026')
    const parsed = m.normalizeQuest(push({ children: [{ offerId: 'activity-one', ariaLabel: '奖励, 新任务',
        href: 'https://www.bing.com/search?q=test', isCompleted: false, isLocked: false }] }), 'autumn-2026')
    assert.equal(m.questGroups(parsed.children, [{ id: 'autumn-2026' }])[0].children.length, 1)
    assert.deepEqual(m.questProgressFromText('Status 0/6 tasks'), { current: 0, max: 6 })
})

test('official disabled children remain locked even when isLocked is false', () => {
    const parsed = m.normalizeQuest(push({ children: [{ offerId: 'disabled-activity', ariaLabel: '奖励, 待开放',
        href: 'https://www.bing.com/search?q=test', isCompleted: false, isLocked: false, isDisabled: true }] }), 'campaign')
    assert.equal(parsed.children[0].locked, true)
    assert.equal(require('./core.cjs').questPending({ quests: [{ id: 'campaign' }], more: parsed.children }, { questId: 'campaign' }).length, 0)
})

test('a disabled App quest control is not clicked despite an older actionable snapshot', async t => {
    const f = await fixture(t, 1); if (!f) return
    await f.page.setContent('<a aria-label="10 分, 任务" aria-disabled="true" href="https://www.bing.com/search" onclick="window.clicked=true;event.preventDefault()">10 分</a>')
    await assert.rejects(d.clickQuestChild(f.page, { title: '任务' }), /APP_CARD_LOCKED_OR_DISABLED/)
    assert.equal(await f.page.evaluate(() => window.clicked === true), false)
})

test('a quest control becoming disabled during actionability checks prevents the actual click', async () => {
    const card = { index: 0, visible: true, ariaLabel: '10 分, 任务', disabled: false, locked: false, complete: false }
    let clicks = 0, disposed = false
    const handle = { click: async options => { if (options?.trial) card.disabled = true; else clicks++ },
        dispose: async () => { disposed = true } }
    const page = { url: () => url('campaign'), locator: () => ({ evaluateAll: async () => [{ ...card }],
        nth: () => ({ elementHandle: async () => handle }) }) }
    await assert.rejects(d.clickQuestChild(page, { title: '任务' }), /APP_CARD_LOCKED_OR_DISABLED/)
    assert.equal(clicks, 0)
    assert.equal(disposed, true)
})

test('completed payload rows cannot hide missing incomplete children or authorize clicks on a full card', async t => {
    const f = await fixture(t, 1); if (!f) return
    const reader = new AppReader({ getPage: () => f.page, entry: 'https://rewards.bing.com/earn', date: m.day() })
    await reader.catalog()
    f.states[0].children = [{ offerId: 'already-done', ariaLabel: '奖励, 已做任务',
        href: 'https://www.bing.com/search', isCompleted: true, isLocked: false }]
    await assert.rejects(reader.readCard(reader.cards[0]), /APP_QUEST_CHILDREN_INCOMPLETE/)
    f.states[0].current = 1
    f.states[0].children[0].isCompleted = false
    await assert.rejects(reader.readCard(reader.cards[0]), /APP_QUEST_STATE_INCONSISTENT/)
    assert.equal(reader.known.quests[0].readStatus, 'failed')
    assert.deepEqual(f.clicks, [])
})

test('App reader reads seven cards including a completed card with no children', async t => {
    const f = await fixture(t, 7); if (!f) return
    const reader = new AppReader({ getPage: () => f.page, entry: 'https://rewards.bing.com/earn' })
    await reader.catalog(); assert.equal(reader.cards.length, 7)
    assert.deepEqual(await reader.readAll(), [])
    assert.equal(reader.known.quests.length, 7)
    assert.ok(reader.known.quests.every(q => q.readStatus === 'fresh'))
    assert.equal(reader.known.quests.find(q => q.id === 'season-1').children, 0)
})

test('a briefly stable partial render is not accepted while the App payload declares more cards', async t => {
    const f = await fixture(t, 3); if (!f) return
    const anchor = q => `<a href="/earn/quest/${q.id}">到期日期 2周后<h2>${q.title}</h2><span>${q.current}/1 个任务</span></a>`
    await f.page.context().route('**/earn', route => route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><meta charset="utf-8"><div id="cards">' + anchor(f.states[0]) + '</div>' +
        push(f.states.map(q => ({ href: '/earn/quest/' + q.id, alt: q.title }))) +
        `<script>setTimeout(()=>document.getElementById('cards').innerHTML+=${JSON.stringify(f.states.slice(1).map(anchor).join(''))},500)</script>` }))
    await f.page.reload()
    const reader = new AppReader({ getPage: () => f.page, entry: 'https://rewards.bing.com/earn' })
    await reader.catalog()
    assert.deepEqual(reader.known.catalog.cardIds, f.states.map(q => q.id))
})

test('a JS-only parent card is resolved through its own navigation, without a guessed ID', async t => {
    const f = await fixture(t, 1); if (!f) return
    await f.page.context().route('**/earn', route => route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><meta charset="utf-8"><button onclick="location.href=\'/earn/quest/season-0\'"><div>到期日期 2周后<h2>活动 0</h2><span>0/1 个任务</span></div></button>' }))
    await f.page.reload()
    const reader = new AppReader({ getPage: () => f.page, entry: 'https://rewards.bing.com/earn' })
    await reader.catalog()
    assert.deepEqual(reader.known.catalog.cardIds, ['season-0'])
    assert.deepEqual(reader.known.catalog.unresolved, [])
    await reader.readAll()
    assert.equal(reader.known.quests[0].readStatus, 'fresh')
})

test('official cross-day activity instructions are read and classified as manual', async t => {
    const f = await fixture(t, 1); if (!f) return
    f.states[0].description = 'Search on your desktop for 5 out of 10 days. (0/5 days complete)'
    const reader = new AppReader({ getPage: () => f.page, entry: 'https://rewards.bing.com/earn' })
    await reader.catalog(); await reader.readAll()
    assert.match(reader.known.more[0].manualReason, /跨日/)
    assert.equal(require('./core.cjs').questPending(reader.known, { questId: 'season-0' }).length, 0)
})

test('incomplete flight data fails one card without erasing its last good observation or later cards', async t => {
    const f = await fixture(t); if (!f) return
    const reader = new AppReader({ getPage: () => f.page, entry: 'https://rewards.bing.com/earn' })
    await reader.catalog(); await reader.readAll()
    const before = structuredClone(reader.known.quests.find(q => q.id === 'season-0'))
    f.states[0].broken = true
    const errors = await reader.readAll()
    assert.equal(errors.length, 1)
    const after = reader.known.quests.find(q => q.id === 'season-0')
    assert.equal(after.readStatus, 'failed')
    assert.equal(after.observedAt, before.observedAt)
    assert.deepEqual(after.progress, before.progress)
    assert.equal(reader.known.more.filter(p => p.questId === after.id).length, 1)
    assert.equal(reader.known.quests.find(q => q.id === 'season-2').readStatus, 'fresh')
})

test('run with limit one discovers and reads all seven cards before and after the one supported click', async t => {
    const f = await fixture(t, 7); if (!f) return
    const saved = []
    const result = await require('./cli.cjs').main(['run', '--limit=1'], {
        sessions: [{ email: 'alpha@example.test', acceptLanguage: 'zh-CN' }], stored: {},
        save: value => saved.push(structuredClone(value)), release: () => {},
        driver: { ...d, launch: async () => ({ page: f.page, version: 'fixture', cleanup: async () => {} }) }
    })
    assert.deepEqual(f.clicks, ['season-0'])
    assert.equal(result.catalog.cardIds.length, 7)
    assert.ok(result.quests.every(q => q.readStatus === 'fresh' && q.progress.current === 1))
    assert.ok(saved.some(s => s.quests?.length === 7 && s.quests.every(q => q.readStatus === 'fresh') && s.quests[0].progress.current === 0))
    assert.equal(saved.at(-1).windowsRun.status, 'success')
})

test('account menus and aria-controls popovers wait for delayed email and reject mismatches', async t => {
    const f = await fixture(t); if (!f) return
    for (const role of ['menu', '']) {
        await f.page.setContent(`<button aria-label="查看个人资料" aria-controls="account" aria-expanded="false" onclick="const p=document.getElementById('account');p.hidden=!p.hidden;this.setAttribute('aria-expanded',String(!p.hidden));if(!p.hidden)setTimeout(()=>p.textContent='alpha@example.test',150)">资料</button><div id="account" ${role ? 'role="' + role + '"' : ''} hidden>加载中</div>`)
        await d.verifyAccount(f.page, 'alpha@example.test', { timeout: 1200 })
        await assert.rejects(d.verifyAccount(f.page, 'wrong@example.test', { timeout: 1200 }), /ACCOUNT_MISMATCH/)
    }
})

test('account UI recovery refreshes then restarts, while identity mismatch never retries', async () => {
    const recoveries = []; let attempts = 0
    await verifyWithRecovery({ verify: async () => { if (++attempts < 3) throw Error('ACCOUNT_DIALOG_OPEN_FAILED') },
        recover: async mode => recoveries.push(mode) })
    assert.deepEqual(recoveries, ['refresh', 'restart'])
    attempts = 0
    await assert.rejects(verifyWithRecovery({ verify: async () => { attempts++; throw Error('ACCOUNT_MISMATCH') },
        recover: async () => assert.fail('must not recover a different account') }), /ACCOUNT_MISMATCH/)
    assert.equal(attempts, 1)
    attempts = 0
    await assert.rejects(verifyWithRecovery({ verify: async () => { attempts++; throw Error('ACCOUNT_DIALOG_OPEN_FAILED') },
        recover: async () => {} }), /ACCOUNT_DIALOG_OPEN_FAILED/)
    assert.equal(attempts, 3)
})

test('same-day restart and web refresh preserve App-only cards, baseline, timestamps and pre-catalog failure', t => {
    const card = { id: 'autumn-2026', title: '秋日活动' }
    let base = cardObservation({ quests: [], more: [] }, card, [], { current: 3, max: 3 }, card.title, '2026-10-15T10:00:00Z')
    base = cardObservation(base, card, [], { current: 3, max: 3 }, card.title, '2026-10-15T11:00:00Z')
    base = cardFailure(base, card, Error('APP_QUEST_CHILDREN_INCOMPLETE'))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-reader-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    m.saveObservation('alpha@example.test', 'earn', base, dir)
    const restored = m.readObservation('alpha@example.test', 'earn', dir)
    const merged = m.mergeAppQuestState(restored, { more: [], quests: [], questSource: 'web' })
    assert.equal(merged.quests[0].progressBaseline.observedAt, '2026-10-15T10:00:00Z')
    assert.equal(merged.quests[0].observedAt, '2026-10-15T11:00:00Z')
    assert.equal(merged.quests[0].readStatus, 'failed')
    const failed = m.mergeAppQuestState({ windowsRun: { status: 'failed', errorCode: 'ACCOUNT_DIALOG_OPEN_FAILED' } }, { more: [], quests: [] })
    assert.equal(failed.windowsRun.status, 'failed')
})

test('a newer web dashboard cannot replace the App task catalog or authoritative completion count', () => {
    const card = { id: 'app-only-campaign', title: '应用独有活动' }
    const app = cardObservation({ quests: [], more: [] }, card, [], { current: 5, max: 5 }, card.title)
    app.observedAt = '2026-10-15T10:00:00Z'
    const web = { observedAt: '2026-10-15T11:00:00Z', more: [{ id: 'unrelated-web-child', questId: 'web-card',
        complete: false, locked: false, href: 'https://www.bing.com/search' }] }
    const view = m.compactView({ sources: { earn: app, web } }, '2026-10-15')
    assert.equal(view.windows.source, 'earn')
    assert.deepEqual(view.windows.quests.map(q => q.id), [card.id])
    assert.deepEqual(view.windows.quests[0].progress, { current: 5, max: 5 })
})

test('collector refresh retains a launch failure before any successful App observation and targets only Windows', async t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rewards-first-launch-'))
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
    const email='alpha@example.test',id='autumn-2026',child={id:'search-days',questId:id,title:'跨日搜索',complete:false,locked:false,href:'https://www.bing.com/search'}
    const snapshot={questSource:'web',quests:[{id,title:'秋日活动',source:'web',readStatus:'failed',readError:'APP_PACKAGE_CHILD_FAILED'}],more:[child],
        windowsRun:{status:'failed',errorCode:'APP_PACKAGE_CHILD_FAILED',retryable:true},catalog:{readStatus:'failed',errorCode:'APP_PACKAGE_CHILD_FAILED'}}
    m.saveObservation(email,'earn',snapshot,dir)
    const result=await require('../collector.cjs').collectAccount({email},{directory:dir,sources:['earn'],fetcher:async url=>new Response(
        String(url).includes('/quest/') ? push({children:[{offerId:child.id,ariaLabel:'奖励, 跨日搜索',href:child.href,isCompleted:false,isLocked:false}]})
        : push([{href:'/earn/quest/'+id,alt:'秋日活动'}]),{headers:{'content-type':'text/html'}})})
    assert.equal(result[0].ok,true)
    const stored=m.readObservation(email,'earn',dir)
    assert.equal(stored.windowsRun.errorCode,'APP_PACKAGE_CHILD_FAILED')
    assert.equal(stored.catalog.readStatus,'failed')
    assert.equal(stored.quests[0].readError,'APP_PACKAGE_CHILD_FAILED')
    assert.equal(stored.quests[0].source,'web')
    const data={date:m.day(),accounts:[{id:m.idFor(email),label:'fixture',sources:{earn:{...stored,observedAt:new Date().toISOString()},
        flyout:{search:{current:60,max:60}},app:{reading:{current:30,max:30,complete:true}}}}]}
    const text=m.summary(data)
    assert.match(text,/Windows Rewards App 通道：读取或执行失败（APP_PACKAGE_CHILD_FAILED）/)
    assert.match(text,/跨日搜索：应用状态未核验（web 预览）/)
    assert.doesNotMatch(text,/跨日搜索：今日可做/)
    const view=m.compactView(data.accounts[0],m.day())
    assert.equal(view.windows.items[0].appSource,'web')
    assert.equal(view.windows.items[0].appReadStatus,'failed')
    const state=require('../auto-retry.cjs').state(data)
    assert.equal(state.channels.windows,true)
    assert.equal(state.channels.web,false)
    assert.deepEqual(require('../auto-retry.cjs').rerunScope([],state),['--windows-only'])
    // A prior day's failure cannot poison today's status.
    const tomorrow=new Date();tomorrow.setDate(tomorrow.getDate()+1)
    const fresh={quests:[{id,source:'web'}],more:[child],questSource:'web'}
    assert.equal(m.preserveAppQuestChildren(email,fresh,dir,tomorrow).windowsRun,undefined)
})

test('failed card reads with no prior count display unknown instead of a zero completion fraction', () => {
    const card = { id: 'unknown-campaign', title: '未读活动', source: 'app' }
    const failed = cardFailure({ quests: [card], more: [] }, card, Error('APP_QUEST_CHILDREN_INCOMPLETE'))
    const text = m.summary({ date: m.day(), accounts: [{ label: 'fixture', sources: { earn: failed } }] })
    assert.match(text, /未读活动 完成数未读取/)
    assert.match(text, /今日可做：未读取/)
    assert.doesNotMatch(text, /0\/0/)
})

test('manual activation and cross-day activities do not trigger an automatic rerun', () => {
    const data = { date: m.day(), accounts: [{ id: 'fixture', sources: { earn: { observedAt: new Date().toISOString(),
        more: [{ id: 'activate', questId: 'autumn', complete: false, locked: false, href: 'https://rewards.bing.com/dashboard' },
            { id: 'multi-day', questId: 'autumn', complete: false, locked: false, href: 'https://www.bing.com/search', manualReason: '跨日' }],
        quests: [{ id: 'autumn', source: 'app', readStatus: 'fresh', progress: { current: 0, max: 2 } }],
        catalog: { readStatus: 'fresh' }, windowsRun: { status: 'success' } } } }] }
    const state = require('../auto-retry.cjs').state(data)
    assert.equal(state.channels.windows, false)
    assert.deepEqual(state.reasons, [])
})

test('a web-only successful retry retains the prior blocked Windows error and nonzero final exit', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-channel-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const lines = [], calls = []; let web = 0
    const snapshot = { date: m.day(), accounts: [{ id: 'fixture', label: 'fixture', sources: { earn: {
        observedAt: new Date().toISOString(), more: [], quests: [], catalog: { readStatus: 'failed' },
        windowsRun: { status: 'failed', errorCode: 'ACCOUNT_MISMATCH', retryable: false } },
        flyout:{search:{current:0,max:60}} } }] }
    const result = await require('../run-complete.cjs').main([], {
        release: () => {}, readProgress: () => snapshot, pause: async () => {},
        journal: { file: path.join(dir, 'fixture.log'), write: text => lines.push(text) },
        monitoredRun: async args => { calls.push(args); if(args[0].includes('windows-rewards'))return 1;
            if(args[1]==='run-collect'){web++;if(web===2)snapshot.accounts[0].sources.flyout.search.current=60;return web===1?1:0}return 0 }
    })
    assert.equal(result, 1)
    assert.equal(calls.filter(a => a[0].includes('windows-rewards')).length, 1)
    assert.equal(web, 2)
    assert.ok(lines.some(l => l.includes('ROUND_SCOPE rerun=web')))
    assert.ok(lines.some(l => l.includes('ROUND_END round=2 exit=1')))
})

test('a later successful Windows retry clears only its own previous failure', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-channel-success-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    let windows = 0
    const snapshot = { date: m.day(), accounts: [{id:'fixture',sources:{flyout:{search:{current:60,max:60}},app:{reading:{current:30,max:30,complete:true}}}}] }
    const result = await require('../run-complete.cjs').main([], {
        release: () => {}, readProgress: () => snapshot, pause: async () => {},
        journal: { file: path.join(dir, 'fixture.log'), write: () => {} },
        monitoredRun: async args => args[0].includes('windows-rewards') && ++windows === 1 ? 1 : 0
    })
    assert.equal(result, 0)
    assert.equal(windows, 2)
})

test('Chinese cross-day text is scoped to its own activity and does not defer the adjacent AI button', async t => {
    const f=await fixture(t,1);if(!f)return
    const children=[{offerId:'days',ariaLabel:'奖励, 搜索天数',href:'https://www.bing.com/search',isCompleted:false,isLocked:false},
        {offerId:'ai',ariaLabel:'奖励, 创意工具',href:'https://www.bing.com/tools/ai/halloween',isCompleted:false,isLocked:false}]
    await f.page.context().route('**/earn/quest/season-0',route=>route.fulfill({contentType:'text/html',body:'<meta charset="utf-8"><h1>活动 0</h1><p>状态 0/2 个任务</p>'+
        '<section><h3>搜索天数</h3><p>在您的桌面上搜索 10 天中的 5 天。（每次搜索必须间隔至少 24 小时。）(1/5 天已完成)</p><a href="https://www.bing.com/search">开始搜索</a></section>'+
        '<section><h3>创意工具</h3><p>探索 AI 工具。</p><a href="https://www.bing.com/tools/ai/halloween">试试吧</a></section>'+push({children})}))
    const reader=new AppReader({getPage:()=>f.page,entry:'https://rewards.bing.com/earn'})
    await reader.catalog();await reader.readAll()
    assert.equal(reader.known.more.find(p=>p.id==='days').deferred,true)
    assert.deepEqual(reader.known.more.find(p=>p.id==='days').dayProgress,{current:1,max:5})
    assert.equal(reader.known.more.find(p=>p.id==='ai').deferred,undefined)
    const report=require('./core.cjs').questReport(reader.known,{questId:'season-0'})
    assert.equal(report.manual.length,0);assert.equal(report.deferred.length,1)
    assert.deepEqual(require('./core.cjs').questPending(reader.known,{questId:'season-0'}).map(p=>p.id),['ai'])
})

test('wallpaper and AI buttons are clicked once through official handlers and verified, then skipped when complete', async t => {
    for(const href of ['https://www.bing.com/apps/wallpaper/themes/halloween','https://www.bing.com/tools/ai/halloween']) {
        const f=await fixture(t,1);if(!f)return;f.states[0].href=href
        d.assertBackgroundCard({target:'_blank',protocol:'https:',destination:href})
        const reader=new AppReader({getPage:()=>f.page,entry:'https://rewards.bing.com/earn'})
        await reader.catalog();await reader.readAll();const card=reader.cards[0]
        const execute=()=>require('./retry-executor.cjs').executeQuest({questId:card.id,read:()=>reader.readCard(card),recover:async()=>{},pause:async()=>{},
            click:async()=>{const handle=await f.page.locator('section a').elementHandle();try{await d.clickWithoutNavigation(f.page,handle)}finally{await handle.dispose()}}})
        const first=await execute();assert.equal(first.pending,0);assert.equal(first.outcomes[0].status,'verified');assert.equal(f.clicks.length,1)
        const second=await execute();assert.equal(second.pending,0);assert.equal(f.clicks.length,1)
    }
})

test('successful button requests with an unchanged official count remain unverified', async t => {
    const f=await fixture(t,1);if(!f)return;f.states[0].href='https://www.bing.com/tools/ai/halloween';f.states[0].noChange=true
    const reader=new AppReader({getPage:()=>f.page,entry:'https://rewards.bing.com/earn'});await reader.catalog();await reader.readAll();const card=reader.cards[0]
    const result=await require('./retry-executor.cjs').executeQuest({questId:card.id,read:()=>reader.readCard(card),recover:async()=>{},pause:async()=>{},randomDelay:()=>5000,
        click:async()=>{const handle=await f.page.locator('section a').elementHandle();try{await d.clickWithoutNavigation(f.page,handle)}finally{await handle.dispose()}}})
    assert.equal(result.pending,1);assert.equal(result.outcomes[0].status,'unverified');assert.equal(f.clicks.length,3)
})

test('a successful read-only App verification clears an old completion error while preserving its history', async t => {
    const f=await fixture(t,1);if(!f)return;f.states[0].current=1;const saved=[]
    await require('./cli.cjs').main(['probe'],{sessions:[{email:'alpha@example.test',acceptLanguage:'zh-CN'}],
        stored:{windowsRun:{status:'failed',errorCode:'OFFICIAL_COMPLETION_UNVERIFIED',observedAt:'2026-10-16T14:16:03Z'}},
        save:value=>saved.push(structuredClone(value)),release:()=>{},driver:{...d,launch:async()=>({page:f.page,version:'fixture',cleanup:async()=>{}})}})
    assert.equal(saved.at(-1).windowsRun.status,'success')
    assert.equal(saved.at(-1).windowsRun.previousFailure.errorCode,'OFFICIAL_COMPLETION_UNVERIFIED')
    assert.deepEqual(f.clicks,[])
})
