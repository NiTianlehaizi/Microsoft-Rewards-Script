'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const m = require('./model.cjs')
const c = require('./collector.cjs')
const { wrapMain, install } = require('./capture.cjs')
const { createServer } = require('./server.cjs')
const email = 'alpha@example.test'
const line = (title, msg, { platform = 'MAIN', level = 'INFO', user = 'alpha', time = '10:00:00.000' } = {}) =>
    `2026-09-05 ${time} [2026/9/5 10:00:00] [${user}] [${level}] ${platform} [${title}] ${msg}`
const start = line('ACCOUNT-START', `开始处理账户: ${email} | geoLocale: CN | locale: zh-CN`)
test('logs across restarts count successful reading events, not run indexes or summaries', () => {
    const first = line('READ-TO-EARN', '已阅读第 1/10 篇文章 | pointsGained=3 | currentBalance=103')
    const text = [
        start,
        first,
        first,
        line('READ-TO-EARN', '读文赚积分完成 | articlesRead=1 | pointsGained=3 | currentBalance=103'),
        line('ACCOUNT-START', `开始处理账户: ${email} | geoLocale: CN | locale: zh-CN`, { time: '11:00:00.000' }),
        line('READ-TO-EARN', '已阅读第 1/10 篇文章 | pointsGained=3 | currentBalance=106', { time: '11:01:00.000' }),
        line('READ-TO-EARN', '未获得积分，停止读文赚积分 | article=2/10 | pointsGained=0 | currentBalance=106')
    ].join('\n')
    const [a] = m.parseLogs(text)
    assert.equal(a.reading.confirmedArticles, 2)
    assert.equal(a.reading.observedPoints, 6)
    assert.equal(a.reading.state, 'stopped-no-points')
})
test('daily quotas persist across another zero-gain run; errors cannot reset balance', () => {
    const [a] = m.parseLogs(
        [
            start,
            line('DAILY-CHECK-IN', '开始每日签到 | currentBalance=100'),
            line('SEARCH-MANAGER', '移动端: skip (complete, 0/0) | 桌面端: run (30/60, missing 30)'),
            line('SEARCH-BING', '获得积分=3 | 当前余额=103 | remaining=27', { platform: 'DESKTOP' }),
            line('SEARCH-MANAGER', '搜索汇总 | 移动端=0 | 桌面端=0 | 额外=0 | 总计=0'),
            line('RUN-END', '全部账户完成 | 获得积分=0 | 现余额=0', { user: 'MAIN' }),
            line('FLOW', '流程失败 | currentBalance=0', { level: 'ERROR' })
        ].join('\n')
    )
    assert.deepEqual([a.search.current, a.search.max, a.balance], [33, 60, 103])
})
test('interleaved users and same-localpart collisions are not assigned to the last account', () => {
    const other = line('ACCOUNT-START', '开始处理账户: beta@example.test | geoLocale: CN | locale: zh-CN', {
        user: 'beta'
    })
    let a = m.parseLogs(
        [start, other, line('READ-TO-EARN', '已阅读第 1/10 篇文章 | pointsGained=3 | currentBalance=103')].join('\n')
    )
    assert.equal(a.find(x => x.id === m.idFor(email)).reading.confirmedArticles, 1)
    a = m.parseLogs(
        [
            start,
            line('ACCOUNT-START', '开始处理账户: alpha@other.test | geoLocale: CN | locale: zh-CN'),
            line('READ-TO-EARN', '已阅读第 1/10 篇文章 | pointsGained=3 | currentBalance=103')
        ].join('\n')
    )
    assert.equal(
        a.reduce((s, x) => s + x.reading.confirmedArticles, 0),
        0
    )
})
test('processing finished does not imply official task completion', () => {
    const [a] = m.parseLogs([start, line('DAILY-SET', '"每日任务"项目处理完毕')].join('\n'))
    assert.equal(a.dailyState, 'processed-unverified')
})
test('numeric missing values remain null; invalid dates rejected', () => {
    for (const n of [null, undefined, '', false, NaN, 'unknown']) assert.equal(m.num(n), null)
    assert.equal(m.validDate('2026-02-30'), false)
    assert.equal(m.validDate('../../config.json'), false)
    assert.equal(m.quota([]), null)
})
test('official web normalization selects only today and strips secrets', () => {
    const p = {
        offerId: 'a',
        title: '<img src=x>',
        complete: true,
        pointProgress: 10,
        pointProgressMax: 10,
        hash: 'SECRET'
    }
    const data = {
        dashboard: {
            userStatus: {
                availablePoints: 10629,
                counters: {
                    pcSearch: [{ pointProgress: 60, pointProgressMax: 60 }],
                    dailyPoint: [{ pointProgress: 110, pointProgressMax: 205 }]
                }
            },
            dailySetPromotions: { '09/05/2026': [p], '09/06/2026': [p, p] },
            morePromotions: [p, p]
        }
    }
    const s = m.normalizeWeb(data, '2026-09-05')
    assert.equal(s.daily.length, 1)
    assert.equal(s.more.length, 1)
    assert.equal(s.mobile, null)
    assert.equal(JSON.stringify(s).includes('SECRET'), false)
    assert.deepEqual(s.webDaily, { current: 110, max: 205 })
})
test('flyout normalizes all four streaks and puzzle from observed exact fields', () => {
    const a = { activityProgress: '1', activity_max: '12', streakCounter: '53', partner_edge_hash: 'SECRET' }
    for (const k of ['bing', 'dset', 'edge', 'sapphire'])
        Object.assign(a, {
            [`partner_${k}_streakEnabled`]: 'True',
            [`partner_${k}_currentStep`]: '3',
            [`partner_${k}_totalSteps`]: '7',
            [`partner_${k}_completed`]: 'True'
        })
    const s = m.normalizeFlyout({
        userInfo: { isRewardsUser: true },
        flyoutResult: { dailyCheckInPromotion: { attributes: a } }
    })
    assert.equal(s.streaks.length, 4)
    assert.deepEqual(s.puzzle, { current: 1, max: 12 })
    assert.equal(s.streakDays, 53)
    assert.equal(JSON.stringify(s).includes('SECRET'), false)
})
test('App reading uses official pointprogress/pointmax, not generic progress/max', () => {
    const s = m.normalizeApp({
        response: {
            balance: 100,
            promotions: [
                {
                    attributes: {
                        type: 'msnreadearn',
                        pointprogress: '30',
                        pointmax: '30',
                        progress: '10',
                        max: '10',
                        complete: 'True',
                        token: 'SECRET'
                    }
                }
            ]
        }
    })
    assert.deepEqual(s.reading, { current: 30, max: 30, complete: true })
    assert.equal(JSON.stringify(s).includes('SECRET'), false)
})
test('missing sessions/logs and corrupt snapshots return graceful empty states', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-progress-test-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    assert.deepEqual(c.loadSessions(dir), [])
    fs.writeFileSync(path.join(dir, '2026-09-05-00000000000000000000-web.json'), '{broken')
    const d = m.readProgress('2026-09-05', { root: dir, directory: dir })
    assert.equal(d.accounts.length, 0)
    assert.equal(d.logState, 'missing')
    assert.equal(d.issues.length, 1)
})
test('snapshot storage isolates account/date/source and does not expose email', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-progress-test-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const at = new Date(2026, 8, 5, 10)
    m.saveObservation(email, 'web', { balance: 100 }, dir, at)
    m.saveObservation(email, 'app', { balance: 101, reading: null }, dir, at)
    let d = m.readProgress('2026-09-05', { root: dir, directory: dir })
    assert.equal(d.accounts.length, 1)
    assert.equal(Object.keys(d.accounts[0].sources).length, 2)
    assert.equal(JSON.stringify(d).includes(email), false)
    assert.equal(m.readProgress('2026-09-06', { root: dir, directory: dir }).accounts.length, 0)
})
test('HTTP collector blocks login redirects, non-GET endpoints and malformed login responses', async () => {
    assert.equal(c.allowed('https://prod.rewardsplatform.microsoft.com/dapi/me/activities'), false)
    assert.equal(c.allowed('https://evil.test/api/getuserinfo'), false)
    const requests = []
    await assert.rejects(
        () =>
            c.get(c.URLS.web, [], null, {}, async (url, opts) => {
                requests.push(opts)
                return { status: 302, headers: new Headers({ location: 'https://login.live.com/' }) }
            }),
        /REDIRECT_BLOCKED/
    )
    assert.equal(requests.length, 1)
    assert.equal(requests[0].method, 'GET')
    await assert.rejects(
        () => c.get(c.URLS.web, [], null, {}, async () => ({ status: 200, text: async () => '<html>login</html>' })),
        /NON_JSON/
    )
    await assert.rejects(
        () =>
            c.get(c.URLS.app, [], null, {}, () => {
                throw new Error('must not fetch')
            }),
        /APP_TOKEN_UNAVAILABLE/
    )
})
test('compact view removes duplicate, future, locked and search rows, but retains distinct same-title tasks', () => {
    const task = (id, title = id, extra = {}) => ({
        id,
        title,
        current: 5,
        max: 5,
        complete: true,
        locked: false,
        ...extra
    })
    const daily = task('Gamification_DailySet_ZHCN_20260905_Child1', 'daily', { current: 10, max: 10 })
    const today = [
        task('ZHstar_Rewards_DailyGlobalOffer_Evergreen_Saturday', '你是否知道答案？'),
        task('ZHstar_Rewards_DailyGlobalOffer_Evergreen_Tuesday', '你是否知道答案？')
    ]
    const a = {
        label: 'al***@example.test',
        log: { mobile: { current: 0, max: 0 } },
        sources: {
            web: { observedAt: '2026-09-05T08:00:00Z', more: [task('wrong-locale', 'English noise')] },
            app: {
                observedAt: '2026-09-05T08:10:00Z',
                reading: { current: 30, max: 30 },
                activities: [
                    daily,
                    daily,
                    ...today,
                    today[0],
                    task('WW_search_global_NewLevel3', 'Search'),
                    task('Gamification_DailySet_ZHCN_20260906_Child1', 'tomorrow'),
                    task('locked', 'locked', { kind: 'urlreward', locked: true })
                ]
            },
            flyout: {
                observedAt: '2026-09-05T08:10:00Z',
                streaks: ['必应搜索连续打卡', '每日连续打卡活动', 'Edge 浏览连续打卡', '必应应用签到'].map(
                    (title, i) => ({ title, current: [3, 6, 1, 6][i], max: 7, complete: true })
                )
            }
        }
    }
    const v = m.compactView(a, '2026-09-05')
    assert.deepEqual(v.daily.count, { current: 1, max: 1 })
    assert.deepEqual(v.more.count, { current: 2, max: 2 })
    assert.deepEqual(v.more.points, { current: 10, max: 10 })
    assert.equal(v.more.source, 'app')
    assert.equal(v.mobile, null)
    const output = m.summary({ date: '2026-09-05', accounts: [a] })
    for (const s of a.sources.flyout.streaks) assert.ok(output.includes(`${s.title.replace('必应应用签到', '必应 App 签到')}：${s.current}/7 天（今日已完成）`))
    for (const hidden of ['English noise', 'tomorrow', 'locked', '移动搜索', '日志补充', '网页今日计数', 'Search'])
        assert.ok(!output.includes(hidden))
})

test('localized newest web catalog is selected whole, without double counting App or daily tasks', () => {
    const task = (id, extra = {}) => ({ id, title: id, current: 5, max: 5, complete: true, ...extra })
    const daily = task('Gamification_DailySet_ZHCN_20260905_Child1')
    const a = {
        sources: {
            web: {
                observedAt: '2026-09-05T09:00:00Z',
                requestLanguage: 'zh-CN',
                daily: [daily],
                more: [daily, task('actual'), task('locked', { locked: true }), task('future_20260906_1')]
            },
            app: { observedAt: '2026-09-05T08:00:00Z', activities: [task('older', { kind: 'urlreward' })] }
        }
    }
    const v = m.compactView(a, '2026-09-05')
    assert.equal(v.more.source, 'web')
    assert.deepEqual(
        v.more.items.map(p => p.id),
        ['actual']
    )
    a.sources.web.more = [task('unknown', { current: null, complete: null })]
    const unknown = m.compactView(a, '2026-09-05')
    assert.equal(unknown.more.count.current, null)
    assert.equal(unknown.more.points, null)
    assert.match(m.summary({ date: '2026-09-05', accounts: [a] }), /unknown：未获取 分/)
})

test('collector preserves saved language on queries and records it without credentials', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-progress-test-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.mkdirSync(path.join(dir, 'sessions'))
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(path.join(dir, 'sessions', 'sessions.db'))
    db.exec('CREATE TABLE sessions (email TEXT, platform TEXT, storage_state TEXT, fingerprint TEXT)')
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(
        email,
        'desktop',
        JSON.stringify({ cookies: [] }),
        JSON.stringify({ headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' } })
    )
    db.close()
    const [session] = c.loadSessions(dir)
    assert.equal(session.acceptLanguage, 'zh-CN,zh;q=0.9')
    const results = await c.collectAccount(session, {
        directory: dir,
        sources: ['web'],
        fetcher: async (url, opts) => {
            assert.equal(opts.method, 'GET')
            assert.equal(opts.headers['Accept-Language'], 'zh-CN,zh;q=0.9')
            return {
                status: 200,
                text: async () => JSON.stringify({ dashboard: { userStatus: { availablePoints: 100 } } })
            }
        }
    })
    assert.equal(results[0].ok, true)
    const stored = m.readProgress(m.day(), { root: dir, directory: dir })
    assert.equal(stored.accounts[0].sources.web.requestLanguage, 'zh-CN,zh;q=0.9')
    assert.equal(JSON.stringify(stored).includes(email), false)
})

test('cookies obey host/path/expiry boundaries and are not sent to unrelated domains', () => {
    const cookie = { name: 'auth', value: 'secret', domain: '.bing.com', path: '/rewards', expires: -1 }
    assert.equal(c.cookieHeader([cookie], 'https://cn.bing.com/rewards/test'), 'auth=secret')
    assert.equal(c.cookieHeader([cookie], 'https://cn.bing.com/rewardsEvil'), '')
    assert.equal(c.cookieHeader([cookie], 'https://bing.com.evil.test/rewards'), '')
    assert.equal(c.cookieHeader([{ ...cookie, expires: 1 }], 'https://cn.bing.com/rewards'), '')
})
test('optional adapter preserves original result, account identity and thrown errors', async () => {
    const expected = { collectedPoints: 10 }
    const calls = []
    class Bot {
        async Main(a) {
            return expected
        }
    }
    const b = new Bot()
    b.cookies = { desktop: [{}] }
    b.accessToken = 'EPHEMERAL'
    b.fingerprintDesktop = { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } }
    assert.equal(
        wrapMain(Bot.prototype, async x => calls.push(x)),
        true
    )
    assert.equal(await b.Main({ email }), expected)
    assert.equal(calls[0].email, email)
    assert.equal(calls[0].token, 'EPHEMERAL')
    assert.equal(calls[0].acceptLanguage, 'zh-CN,zh;q=0.9')
    assert.equal(wrapMain(Bot.prototype), false)
    const err = new Error('original')
    class Failed {
        async Main() {
            throw err
        }
    }
    const f = new Failed()
    f.cookies = { mobile: [{}] }
    wrapMain(Failed.prototype, async () => {
        throw new Error('collector')
    })
    await assert.rejects(
        () => f.Main({ email }),
        x => x === err
    )
    assert.equal(wrapMain({}), false)
})
test('CommonJS loader installs the adapter before asynchronous main invokes account work', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-progress-test-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const entry = path.join(dir, 'index.cjs')
    fs.writeFileSync(
        entry,
        `class MicrosoftRewardsBot { constructor(){this.cookies={desktop:[{}]}} async Main(){return 42} }; exports.MicrosoftRewardsBot=MicrosoftRewardsBot; exports.run=(async()=>{await Promise.resolve();return new MicrosoftRewardsBot().Main({email:'alpha@example.test'})})()`
    )
    const calls = []
    const undo = install(entry, async a => {
        calls.push(a.email)
        return []
    })
    t.after(undo)
    assert.equal(await require(entry).run, 42)
    assert.deepEqual(calls, [email])
    delete require.cache[entry]
})
test('local server serves page/data and handles no login, invalid dates, hostile hosts and mutations', async t => {
    const s = createServer({
        read: date => ({ schemaVersion: 1, date, accounts: [], logState: 'missing' }),
        update: async () => [{ ok: false, code: 'NO_SAVED_SESSION' }]
    })
    await new Promise(r => s.listen(0, '127.0.0.1', r))
    t.after(() => new Promise(r => s.close(r)))
    const base = 'http://127.0.0.1:' + s.address().port
    for (const endpoint of ['/', '/app.js', '/style.css', '/api/progress'])
        assert.equal((await fetch(base + endpoint)).status, 200)
    assert.equal((await fetch(base + '/api/progress?date=2026-02-30')).status, 400)
    const hostile = await new Promise((resolve, reject) => {
        const req = require('node:http').get(base + '/api/progress', { headers: { Host: 'evil.test' } }, r => {
            r.resume()
            r.on('end', () => resolve(r.statusCode))
        })
        req.on('error', reject)
    })
    assert.equal(hostile, 403)
    assert.equal(
        (
            await fetch(base + '/api/refresh', {
                method: 'POST',
                headers: { Origin: 'https://evil.test', 'X-Progress-Request': '1' }
            })
        ).status,
        403
    )
    assert.equal((await fetch(base + '/api/refresh', { method: 'POST' })).status, 403)
    assert.equal((await fetch(base + '/start', { method: 'POST' })).status, 405)
    const response = await fetch(base + '/api/refresh', { method: 'POST', headers: { 'X-Progress-Request': '1' } })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).results[0].code, 'NO_SAVED_SESSION')
    assert.equal(
        (await fetch(base + '/api/refresh', { method: 'POST', headers: { 'X-Progress-Request': '1' } })).status,
        429
    )
})

test('Windows App points include locked completed offers, exclude future dates and do not duplicate normal more', () => {
    const pc = (n, extra = {}) => ({ id: `WW_Moreactivities_RewardsApp_offer_20260906_${n}`, title: `PC ${n}`, complete: true, current: 10, max: 10, locked: true, ...extra })
    const account = { label: 'test', sources: { web: { requestLanguage: 'zh-CN', observedAt: '2026-09-06T14:00:00Z', more: [pc(1), pc(1), pc(2, {locked:false}), pc(3, {id:'WW_Moreactivities_RewardsApp_offer_20260907_3'}), {id:'normal',title:'normal',complete:true,current:5,max:5}] } } }
    const view = m.compactView(account, '2026-09-06')
    assert.deepEqual(view.windows.points, {current:20,max:20})
    assert.deepEqual(view.windows.count, {current:2,max:2})
    assert.deepEqual(view.more.points, {current:5,max:5})
    assert.match(m.summary({date:'2026-09-06',accounts:[account]}), /Windows Rewards App 任务：2\/2 项，20\/20 分/)
    assert.equal(m.compactView({sources:{}}, '2026-09-06').windows.points, null)
})

test('earn page payload supplies the Windows offers the retired dashboard API no longer answers', () => {
    const card = (id, extra = {}) => ({ offerId: id, name: id, title: id, points: 10, isCompleted: false, isLocked: true, unlockCriteria: 'rewardsApp', ...extra })
    const flight = payload => `<script>self.__next_f.push([1,${JSON.stringify('4c:' + JSON.stringify(['$', '$L1e', null, { children: { activityCards: payload } }]))}])</script>`
    const html = flight([
        card('WW_Moreactivities_RewardsApp_offer_20260906_1'),
        card('WW_Moreactivities_RewardsApp_offer_20260906_2', { isCompleted: true, isLocked: false, unlockCriteria: undefined }),
        card('WW_Moreactivities_RewardsApp_offer_20260907_3'),
        card('ZHstar_Rewards_DailyGlobalOffer_Evergreen_Monday', { points: 5, isLocked: false, unlockCriteria: undefined }),
        card('WW_Rewards_Campaign_RAF_Engagement_20250926_2', { points: 0 })
    ])
    const snapshot = m.normalizeEarn(html, '2026-09-06')
    assert.deepEqual(snapshot.more.map(p => p.id), [
        'WW_Moreactivities_RewardsApp_offer_20260906_1',
        'WW_Moreactivities_RewardsApp_offer_20260906_2',
        'ZHstar_Rewards_DailyGlobalOffer_Evergreen_Monday'
    ])
    assert.deepEqual(snapshot.more[0], {
        id: 'WW_Moreactivities_RewardsApp_offer_20260906_1',
        kind: 'urlreward',
        title: 'WW_Moreactivities_RewardsApp_offer_20260906_1',
        current: 0,
        max: 10,
        complete: false,
        locked: true
    })
    assert.deepEqual({ current: snapshot.more[1].current, complete: snapshot.more[1].complete, locked: snapshot.more[1].locked }, { current: 10, complete: true, locked: false })
    assert.throws(() => m.normalizeEarn('<html>login</html>', '2026-09-06'), /EARN_SCHEMA_OR_LOGIN/)
    assert.throws(() => m.normalizeEarn(null, '2026-09-06'), /EARN_SCHEMA_OR_LOGIN/)
})

test('earn source carries the Windows group while the dashboard snapshot is unavailable', () => {
    const pc = (n, extra = {}) => ({ id: `WW_Moreactivities_RewardsApp_offer_20260906_${n}`, title: `PC ${n}`, complete: false, current: 0, max: 10, locked: true, ...extra })
    const earn = { requestLanguage: 'zh-CN,zh;q=0.9', observedAt: '2026-09-06T14:00:00Z', more: [pc(1), pc(2)] }
    const view = m.compactView({ label: 'test', sources: { earn } }, '2026-09-06')
    assert.equal(view.windows.source, 'earn')
    assert.deepEqual(view.windows.points, { current: 0, max: 20 })
    assert.match(m.summary({ date: '2026-09-06', accounts: [{ label: 'test', sources: { earn } }] }), /Windows Rewards App 任务：0\/2 项，0\/20 分/)
    // A read that returned no Windows offer is still a completed read, not a failed query.
    const empty = m.compactView({ label: 'test', sources: { earn: { requestLanguage: 'zh-CN', observedAt: '2026-09-06T14:00:00Z', more: [] } } }, '2026-09-06')
    assert.equal(empty.windows.source, 'earn')
    assert.equal(empty.windows.items.length, 0)
    assert.match(m.summary({ date: '2026-09-06', accounts: [{ label: 'test', sources: {} }] }), /官方清单未能读取/)
})

test('collector reaches the earn page and still refuses other rewards hosts and paths', () => {
    assert.equal(c.allowed('https://rewards.bing.com/earn'), true)
    assert.equal(c.allowed('https://rewards.bing.com/dashboard'), false)
    assert.equal(c.allowed('https://rewards.bing.com/earn?x=1'), true)
    assert.equal(c.allowed('http://rewards.bing.com/earn'), false)
    assert.equal(c.allowed('https://evil.test/earn'), false)
})

test('combined runner sequences upstream, PC, summary; independent failures continue but cancellation stops actions', async () => {
    const runner = require('./run-complete.cjs')
    let calls = []
    assert.equal(await runner.execute(['--hidden-target'], async args => { calls.push(args); return 0 }, () => {}), 0)
    assert.deepEqual(calls, [['cli.cjs','run-collect'],['windows-rewards-hidden-target/cli.cjs','run','--limit=5'],['cli.cjs','refresh']])
    calls = []
    assert.equal(await runner.execute([], async args => { calls.push(args); return calls.length === 1 ? 7 : 0 }, () => {}), 7)
    assert.deepEqual(calls, [['cli.cjs','run-collect'],['windows-rewards/cli.cjs','run','--limit=5'],['cli.cjs','refresh']])
    calls = []
    assert.equal(await runner.execute([], async args => { calls.push(args); return calls.length === 1 ? 130 : 0 }, () => {}), 130)
    assert.deepEqual(calls, [['cli.cjs','run-collect'],['cli.cjs','refresh']])
    assert.equal(runner.plan(['--windows-only','--account=2'])[0].args.at(-1), '--account=2')
})

test('today points use the official weekday earnings, never a channel quota or summed task totals', () => {
    const raw = {dashboard:{userStatus:{availablePoints:10979,counters:{dailyPoint:[{pointProgress:160,pointProgressMax:160}]}}},status:{pointsSummary:[{dayOfWeek:0,pointsEarned:300},{dayOfWeek:6,pointsEarned:195}]}}
    assert.equal(m.normalizeWeb(raw,'2026-09-06').todayPoints,300)
    assert.equal(m.normalizeWeb(raw,'2026-09-07').todayPoints,null)
    raw.status.pointsSummary.push({dayOfWeek:0,pointsEarned:123})
    assert.equal(m.normalizeWeb(raw,'2026-09-06').todayPoints,null)
})

test('today points come from the flyout level-info card while the dashboard API cannot answer', () => {
    const flyout = {
        userInfo: { isRewardsUser: true, balance: 13544 },
        flyoutResult: {
            userStatus: { availablePoints: 13544 },
            levelInfoPromotion: { attributes: { todays_points: '235' } },
            dailyCheckInPromotion: { attributes: { streakCounter: '65', activityProgress: 8, activity_max: 12 } }
        }
    }
    assert.equal(m.normalizeFlyout(flyout).todayPoints, 235)
    // A missing card means unknown, never zero.
    const bare = { userInfo: { isRewardsUser: true, balance: 1 }, flyoutResult: { userStatus: { availablePoints: 1 } } }
    assert.equal(m.normalizeFlyout(bare).todayPoints, null)
    const account = { label: 'test', sources: { flyout: { ...m.normalizeFlyout(flyout), observedAt: '2026-09-17T13:00:00Z' } } }
    assert.match(m.summary({ date: '2026-09-17', accounts: [account] }), /今日积分：235 分/)
    // Whichever observation is newer wins, so a stale snapshot cannot override the live figure.
    const view = (webAt, flyoutAt) =>
        m.compactView(
            {
                label: 'test',
                sources: {
                    web: { todayPoints: 180, observedAt: webAt },
                    flyout: { todayPoints: 235, observedAt: flyoutAt }
                }
            },
            '2026-09-17'
        ).todayPoints
    assert.equal(view('2026-09-17T10:00:00Z', '2026-09-17T13:00:00Z'), 235)
    assert.equal(view('2026-09-17T14:00:00Z', '2026-09-17T13:00:00Z'), 180)
})

test('summary left aligns all rows and colors entire lines by completion; general fields stay white', () => {
    const account = {label:'te***@example.test',sources:{web:{balance:100,todayPoints:20,requestLanguage:'zh-CN',search:{current:60,max:60},daily:[],more:[]},app:{reading:{current:3,max:30}},flyout:{streakDays:54,puzzle:{current:3,max:12},streaks:[{title:'必应搜索连续打卡',current:4,max:7,complete:true},{title:'Edge 浏览连续打卡',current:2,max:7,complete:false}]}}}
    const data={date:'2026-09-06',accounts:[account]}
    const output=m.summary(data,{color:true})
    assert.ok(output.includes('\x1b[97m积分余额：100 分\x1b[0m\n\x1b[97m今日积分：20 分\x1b[0m'))
    assert.ok(output.includes('\x1b[92mPC / Edge 搜索：60/60 分\x1b[0m'))
    assert.ok(output.includes('\x1b[91mApp 阅读：3/30 分\x1b[0m'))
    assert.ok(output.includes('\x1b[93m更多活动：未查询到\x1b[0m'))
    assert.ok(output.includes('\x1b[92m必应搜索连续打卡：4/7 天（今日已完成）\x1b[0m'))
    assert.ok(output.includes('\x1b[91mEdge 浏览连续打卡：2/7 天（今日未完成）\x1b[0m'))
    assert.ok(output.includes('\x1b[97m拼图进度：3/12\x1b[0m'))
    assert.equal(m.summary(data).includes('\x1b'),false)
    assert.ok(m.summary(data).split('\n').every(line=>!line.startsWith(' ')))
})

test('weekly quest children ride the windows group with locked ones excluded from today count', () => {
    const child = (n, extra = {}) => ({ id: `WW_pcchild${n}_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard`, title: `任务${n}`, complete: false, locked: true, ...extra })
    const earn = { requestLanguage: 'zh-CN', observedAt: '2026-09-27T10:40:00Z', more: [child(1, { locked: false }), child(2)], questSource: 'app' }
    const view = m.compactView({ label: 'test', sources: { earn } }, '2026-09-27')
    assert.equal(view.windows.source, 'earn')
    assert.equal(view.windows.questSource, 'app')
    assert.equal(view.windows.items.length, 2)
    assert.deepEqual(view.windows.count, { current: 0, max: 1 })
    assert.equal(view.windows.points, null)
    assert.match(m.summary({ date: '2026-09-27', accounts: [{ label: 'test', sources: { earn } }] }), /Windows Rewards App 任务：每周任务 完成数未读取（今日可见 2 项），今日可做 0\/1 项/)
    const done = { label: 'test', sources: { earn: { ...earn, more: [child(1, { locked: false, complete: true }), child(2)] } } }
    assert.match(m.summary({ date: '2026-09-27', accounts: [done] }), /每周任务 完成数未读取（今日可见 2 项），今日可做 0\/0 项，待解锁 1 项/)
})

test('web-side quest previews defer unlock state to the app', () => {
    const child = n => ({ id: `WW_pcchild${n}_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard`, title: `任务${n}`, complete: false, locked: true })
    const earn = { requestLanguage: 'zh-CN', observedAt: '2026-09-27T10:40:00Z', more: [child(1), child(2)], questSource: 'web' }
    const view = m.compactView({ label: 'test', sources: { earn } }, '2026-09-27')
    assert.equal(view.windows.questSource, 'web')
    assert.equal(view.windows.count, null)
    assert.match(m.summary({ date: '2026-09-27', accounts: [{ label: 'test', sources: { earn } }] }), /每周任务 完成数未读取（web 预览，解锁与完成状态以应用内为准）/)
})

test('a quest-only earn page parses without offers and reports the parent quest', () => {
    const push = text => `<script>self.__next_f.push([1,${JSON.stringify(text)}])</script>`
    const html =
        push('4:[' + JSON.stringify({ href: '/earn/quest/WW_pcparent_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard', alt: '桌面奖励应用每周专属任务' }) + ']') +
        push('5:{"activityCards":[]}')
    const snapshot = m.normalizeEarn(html, '2026-09-27')
    assert.equal(snapshot.more.length, 0)
    assert.equal(snapshot.quests.length, 1)
    assert.equal(snapshot.quests[0].id, 'WW_pcparent_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard')
    assert.equal(snapshot.quests[0].title, '桌面奖励应用每周专属任务')
    assert.throws(() => m.normalizeEarn(push('5:{}'), '2026-09-27'), /EARN_SCHEMA_OR_LOGIN/)
})

test('quest page children parse from the flight payload with unlock flags', () => {
    const push = text => `<script>self.__next_f.push([1,${JSON.stringify(text)}])</script>`
    const child = n => ({
        offerId: `WW_pcchild${n}_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard`,
        ariaLabel: `奖励应用专享, 任务${n}`,
        hash: 'a'.repeat(64),
        href: 'https://www.bing.com/search?q=x&form=ML2Y2H',
        isCompleted: n === 1,
        isLocked: n !== 1
    })
    const parsed = m.normalizeQuest(push('6:' + JSON.stringify({ children: [child(1), child(2)] })))
    assert.equal(parsed.children.length, 2)
    assert.deepEqual(
        { complete: parsed.children[0].complete, locked: parsed.children[0].locked, title: parsed.children[0].title },
        { complete: true, locked: false, title: '任务1' }
    )
    assert.equal(parsed.children[1].complete, false)
    assert.equal(m.normalizeQuest(push('7:' + JSON.stringify({ children: [{ offerId: 'WW_pcchild9_urlreward_other' }] }))).children.length, 0)
})

test('an app-side quest observation survives later web refreshes on the same day', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-quest-preserve-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const child = locked => ({ id: 'WW_pcchild2_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard', title: '你喜欢悬疑小说吗？', complete: false, locked })
    m.saveObservation(email, 'earn', { more: [child(false)], quests: [{ id: 'q', children: 1 }], questSource: 'app' }, dir)
    const refreshed = m.preserveAppQuestChildren(
        email,
        { more: [child(true)], quests: [{ id: 'q', children: 1 }], questSource: 'web' },
        dir
    )
    assert.equal(refreshed.questSource, 'app')
    assert.deepEqual(refreshed.more, [child(false)])
    const withoutAppDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-quest-webonly-'))
    t.after(() => fs.rmSync(withoutAppDir, { recursive: true, force: true }))
    const withoutApp = m.preserveAppQuestChildren(email, { more: [child(true)], questSource: 'web' }, withoutAppDir)
    assert.equal(withoutApp.questSource, 'web')
    assert.deepEqual(withoutApp.more, [child(true)])
    // 应用侧写入是最新权威：直接落盘，不被旧应用侧观测覆盖
    const appWrite = { more: [child(false, { locked: false })], questSource: 'app' }
    const passed = m.preserveAppQuestChildren(email, appWrite, dir)
    assert.equal(passed, appWrite)
})

test('quest progress text is the honest completion count once children leave the list', () => {
    const child = n => ({ id: `WW_pcchild${n}_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard`, title: `任务${n}`, complete: false, locked: true })
    const weekly = 'WW_pcparent_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard'
    const earn = { requestLanguage: 'zh-CN', observedAt: '2026-09-28T04:17:00Z', more: [child(4)], quest: { id: weekly, children: [child(4)], progress: { current: 2, max: 8 } }, questSource: 'app' }
    const view = m.compactView({ label: 'test', sources: { earn } }, '2026-09-28')
    assert.deepEqual(view.windows.questProgress, { current: 2, max: 8 })
    assert.match(m.summary({ date: '2026-09-28', accounts: [{ label: 'test', sources: { earn } }] }), /每周任务 2\/8 项，今日可做 0\/0 项，待解锁 1 项/)
})
