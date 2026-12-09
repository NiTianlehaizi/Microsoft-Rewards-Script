'use strict'
const test = require('node:test'),
    assert = require('node:assert/strict')
const fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path')
const core = require('./core.cjs'),
    cli = require('./cli.cjs'),
    driver = require('./driver.cjs'),
    lifecycle = require('./lifecycle.cjs')
const date = '2026-09-05'
const task = (n, extra = {}) => ({
    id: `WW_Moreactivities_RewardsApp_offer_20260905_${n}`,
    title: `任务 ${n}`,
    current: 0,
    max: 10,
    complete: false,
    locked: true,
    ...extra
})
const snapshot = items => ({ balance: 100, more: items })
const card = (extra = {}) => ({
    index: 1,
    visible: true,
    ids: [],
    titles: ['任务 1'],
    disabled: false,
    locked: false,
    complete: false,
    ...extra
})
const opts = { date, now: () => date, pause: async () => {} }

test('only dated PC-exclusive task IDs are selected and deduplicated', () => {
    const result = core.tasks(
        snapshot([
            task(1),
            task(1),
            task(2, { id: 'WW_Moreactivities_RewardsApp_offer_20260906_2' }),
            task(3, { id: 'Search' })
        ]),
        date
    )
    assert.equal(result.length, 1)
    assert.equal(core.isWindowsOffer(task(1).id, 'invalid'), false)
})
test('web lock is independent of completion and PC points are reported separately', () => {
    const result = core.report(snapshot([1, 2, 3, 4, 5].map(n => task(n, { complete: true, current: 10 }))), date)
    assert.match(result.text, /5\/5；积分 50\/50/)
})
test('missing data and unknown fields do not become zero or complete', () => {
    assert.match(core.report(snapshot([]), date).text, /未获取/)
    assert.match(core.report(snapshot([task(1, { current: null })]), date).text, /未获取/)
})
test('exact IDs take priority over duplicate titles; ambiguous titles stop', () => {
    assert.equal(core.selectCard([card({ index: 1, ids: [task(1).id] }), card({ index: 2 })], task(1)), 1)
    assert.throws(() => core.selectCard([card(), card({ index: 2 })], task(1)), /CARD_NOT_UNIQUE/)
    assert.equal(core.cleanTitle(' 飞往微笑之国（仅限奖励应用） '), '飞往微笑之国')
})
test('locked, disabled and completed UI cards cannot be clicked', () => {
    for (const extra of [{ locked: true }, { disabled: true }])
        assert.throws(() => core.selectCard([card(extra)], task(1)), /LOCKED_OR_DISABLED/)
    assert.throws(() => core.selectCard([card({ complete: true })], task(1)), /ALREADY_COMPLETE/)
    assert.equal(core.selectCard([card({ complete: true })], task(1), { allowCompleted: true }), 1)
})
test('all complete means no clicks', async () => {
    const r = await core.execute({
        ...opts,
        read: async () => snapshot([task(1, { complete: true, current: 10 })]),
        click: async () => assert.fail('no click')
    })
    assert.equal(r.pending, 0)
    assert.equal(r.outcomes.length, 0)
})
test('default limit is one genuine action with official completion verification', async () => {
    const items = [task(1), task(2)]
    let clicks = 0
    const r = await core.execute({
        ...opts,
        read: async () => snapshot(structuredClone(items)),
        click: async p => {
            clicks++
            Object.assign(
                items.find(x => x.id === p.id),
                { complete: true, current: 10 }
            )
        }
    })
    assert.equal(clicks, 1)
    assert.equal(r.pending, 1)
    assert.equal(r.outcomes[0].status, 'verified')
})
test('no official change stops after bounded polls without a repeated action', async () => {
    let clicks = 0,
        reads = 0
    await assert.rejects(
        core.execute({
            ...opts,
            limit: 5,
            read: async () => {
                reads++
                return snapshot([task(1), task(2)])
            },
            click: async () => clicks++
        }),
        /UNVERIFIED/
    )
    assert.equal(clicks, 1)
    assert.equal(reads, 5)
})
test('external completion before clicking is skipped', async () => {
    let reads = 0
    const r = await core.execute({
        ...opts,
        read: async () => snapshot([task(1, ++reads > 1 ? { complete: true, current: 10 } : {})]),
        click: async () => assert.fail('no click')
    })
    assert.equal(r.outcomes[0].status, 'already-complete')
})
test('date change and unknown state prevent task input', async () => {
    await assert.rejects(
        core.execute({
            ...opts,
            now: () => '2026-09-06',
            read: async () => snapshot([task(1)]),
            click: async () => assert.fail()
        }),
        /DATE_CHANGED/
    )
    await assert.rejects(
        core.execute({
            ...opts,
            read: async () => snapshot([task(1, { complete: null })]),
            click: async () => assert.fail()
        }),
        /UNKNOWN_TASK_STATE/
    )
})
test('completion with missing or zero maximum is not credited', async () => {
    let clicked = false
    await assert.rejects(
        core.execute({
            ...opts,
            read: async () => snapshot([task(1, clicked ? { complete: true, current: 10, max: null } : {})]),
            click: async () => {
                clicked = true
            }
        }),
        /UNVERIFIED/
    )
})
test('uncertain UI action errors do not trigger another click', async () => {
    let clicks = 0
    await assert.rejects(
        core.execute({
            ...opts,
            read: async () => snapshot([task(1), task(2)]),
            click: async () => {
                clicks++
                throw Error('DETACHED')
            }
        }),
        /DETACHED/
    )
    assert.equal(clicks, 1)
})
test('parameters are bounded and multiple-account selection is explicit', () => {
    assert.deepEqual(cli.options([]), { mode: 'check', limit: 1, account: null })
    assert.equal(cli.options(['run', '--limit=5', '--account=2']).account, 2)
    for (const args of [
        ['run', '--limit=0'],
        ['run', '--limit=6'],
        ['run', '--account=0'],
        ['run', '--unknown=2']
    ])
        assert.throws(() => cli.options(args))
})
test('account checks require an unambiguous matching email and official identity', () => {
    assert.equal(driver.emailMatches('账户 alpha@example.test', 'alpha@example.test'), true)
    assert.equal(driver.emailMatches('alpha@example.test beta@example.test', 'alpha@example.test'), false)
    assert.equal(driver.emailMatches('other@example.test', 'alpha@example.test'), false)
    assert.throws(() => cli.assertIdentity(null, null), /UNAVAILABLE/)
    assert.throws(() => cli.assertIdentity('one', 'two'), /MISMATCH/)
    cli.assertIdentity('one', 'one')
})
test('driver rejects non-official pages and unsafe process/port arguments', () => {
    for (const url of [
        'http://rewards.bing.com/earn',
        'https://rewards.bing.com.evil.test/earn',
        'https://user@rewards.bing.com/earn',
        'https://login.live.com/'
    ])
        assert.equal(driver.trustedPage(url), false)
    assert.equal(driver.trustedPage('https://rewards.bing.com/earn'), true)
    assert.throws(() => driver.ownedPortCheck('1;bad', 9222))
    assert.throws(() => driver.ownedPortCheck(123, 65536))
    assert.match(driver.ownedPortCheck(123, 9222), /127\.0\.0\.1/)
})

test('background mode uses the native hidden flag and rejects explicit window/protocol launches', () => {
    assert.deepEqual(driver.BACKGROUND_ARGS, ['--hidden'])
    driver.assertBackgroundCard({ target: '_self', protocol: 'https:' })
    driver.assertBackgroundCard({ target: '_blank', protocol: 'https:', destination: 'https://www.bing.com/search' })
    for (const candidate of [
        { target: '_blank', protocol: 'https:' },
        { target: '_blank', protocol: 'https:', destination: 'https://other.test/search' },
        { target: '', protocol: 'ms-rewards:' },
        { target: '', protocol: null }
    ])
        assert.throws(() => driver.assertBackgroundCard(candidate), /BACKGROUND_TASK_UNSUPPORTED/)
})

test('background click suppresses navigation while official-style press handler runs once; listener is removed', async t => {
    const { chromium } = require('patchright')
    if (!fs.existsSync(chromium.executablePath())) return t.skip('Chromium unavailable')
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext()
    let reports = 0
    await context.route('**/*', route => {
        if (route.request().method() === 'POST') {
            reports++
            return route.fulfill({ contentType: 'application/json', body: '{}' })
        }
        return route.fulfill({ contentType: 'text/html', body: '<a href="https://www.bing.com/search?q=test" target="_blank" onpointerup="fetch(\'/report\',{method:\'POST\'})">Task</a>' })
    })
    const page = await context.newPage()
    await page.goto('https://rewards.bing.com/earn')
    const element = await page.locator('a').elementHandle()
    const result = await driver.clickWithoutNavigation(page, element)
    assert.equal(reports, 1)
    assert.equal(result.navigationSuppressed, 1)
    assert.equal(result.newPages, 0)
    assert.deepEqual(result.officialPostStatuses, [200])
    assert.equal(context.pages().length, 1)
    assert.equal(page.url(), 'https://rewards.bing.com/earn')
    assert.equal(await element.evaluate(el => {
        const event = new MouseEvent('click', { cancelable: true })
        el.removeAttribute('href')
        el.dispatchEvent(event)
        return event.defaultPrevented
    }), false)
    await element.dispose()
})
test('lock blocks concurrent execution and releases idempotently after failures', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-pc-test-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const location = path.join(dir, 'run.lock'),
        release = lifecycle.lockFile(location)
    assert.throws(() => lifecycle.lockFile(location), /ALREADY_RUNNING/)
    release()
    release()
    assert.equal(fs.existsSync(location), false)
})
test('cancel interrupts waits instead of leaving a background execution', async () => {
    const abort = new AbortController(),
        p = lifecycle.pause(10000, abort.signal)
    abort.abort()
    await assert.rejects(p, /CANCELLED/)
    assert.throws(() => lifecycle.guard(abort.signal), /CANCELLED/)
})

test('Chromium fixture: profile verification, navigation, exact card detection and one UI click', async t => {
    const { chromium } = require('patchright')
    if (!fs.existsSync(chromium.executablePath()))
        return t.skip('Installed Chromium unavailable; no download attempted')
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext()
    const html = `<!doctype html><meta charset="utf-8"><button aria-label="查看个人资料" onclick="document.querySelector('dialog').showModal()">资料</button><dialog>alpha@example.test</dialog><a href="/earn">积分赚取</a><a id="exclusive" href="/article" data-offerid="${task(1).id}" onclick="event.preventDefault();this.dataset.clicks=String(Number(this.dataset.clicks||0)+1)"><h3>任务 1（仅限奖励应用）</h3><span>10</span><span>未开始</span></a><button onclick="throw Error('must not click')">无关任务</button>`
    await context.route('**/*', r =>
        new URL(r.request().url()).hostname === 'rewards.bing.com'
            ? r.fulfill({ contentType: 'text/html', body: html })
            : r.abort()
    )
    const page = await context.newPage()
    await page.goto('https://rewards.bing.com/dashboard')
    await driver.verifyAccount(page, 'alpha@example.test')
    assert.equal(await driver.earnPage(page), 'https://rewards.bing.com/earn')
    const available = await driver.cards(page)
    assert.ok(Number.isInteger(core.selectCard(available, task(1))))
    await driver.clickTask(page, task(1))
    assert.equal(await page.locator('#exclusive').getAttribute('data-clicks'), '1')
    await page.locator('#exclusive').evaluate(el => {
        el.innerHTML = '<h3>任务 1</h3><span>已完成</span>'
    })
    await assert.rejects(driver.clickTask(page, task(1)), /ALREADY_COMPLETE/)
    assert.equal(await page.locator('#exclusive').getAttribute('data-clicks'), '1')
})
