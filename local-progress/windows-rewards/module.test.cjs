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

test('Windows commands use a deterministic shell, encoding and child-only module environment', async t => {
    const original=process.env.PSModulePath
    process.env.PSModulePath='test-powershell7-module'
    t.after(()=>{if(original===undefined)delete process.env.PSModulePath;else process.env.PSModulePath=original})
    let called=false
    await driver.windowsScript("'中文'",{stage:'APP_PACKAGE_QUERY_FAILED',run:async(exe,args,options)=>{
        called=true
        assert.equal(path.basename(exe),'powershell.exe')
        assert.ok(path.isAbsolute(exe))
        assert.ok(args.includes('-EncodedCommand'))
        assert.match(Buffer.from(args.at(-1),'base64').toString('utf16le'),/OutputEncoding=.*UTF8Encoding/)
        assert.match(Buffer.from(args.at(-1),'base64').toString('utf16le'),/中文/)
        assert.equal(options.windowsHide,true)
        assert.ok(!Object.keys(options.env).some(k=>k.toLowerCase()==='psmodulepath'))
        return {stdout:'ok'}
    }})
    assert.equal(called,true)
    assert.equal(process.env.PSModulePath,'test-powershell7-module')
    await assert.rejects(driver.windowsScript('test',{stage:'APP_LISTENER_OWNERSHIP_FAILED',run:async()=>{throw Object.assign(Error('denied'),{code:'EPERM'})}}),e=>e.message==='APP_LISTENER_OWNERSHIP_FAILED'&&e.cause.code==='EPERM')
})

test('installed App schema and publisher failures retain specific error codes', async t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rewards-package-test-'))
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
    fs.writeFileSync(path.join(dir,'microsoft-rewards-desktop.exe'),'fixture')
    const app={location:dir,publisher:'CN=Microsoft Corporation, O=Microsoft Corporation',family:'Microsoft.24183918CCDA_8wekyb3d8bbwe',appId:'MicrosoftRewards',ownerCreated:'639278299015076906',version:'fixture',running:0}
    assert.equal((await driver.installedApp({query:async()=>({stdout:JSON.stringify(app)})})).appId,'MicrosoftRewards')
    for(const value of ['invalid',JSON.stringify({...app,running:'0'}),JSON.stringify({...app,family:'other-package'})])
        await assert.rejects(driver.installedApp({query:async()=>({stdout:value})}),/APP_PACKAGE_RESPONSE_INVALID/)
    await assert.rejects(driver.installedApp({query:async()=>({stdout:JSON.stringify({...app,publisher:'other'})})}),/APP_PUBLISHER_MISMATCH/)
})

function activationDirectory(source) {
    const inner=Buffer.from(source.match(/EncodedCommand ([A-Za-z0-9+/=]+)/)[1],'base64').toString('utf16le')
    assert.match(inner,/Start-Process.*-WindowStyle Hidden/)
    assert.match(inner,/while \(\$appProcess -and !\$appProcess.HasExited\)/)
    assert.match(inner,/\$ownerProcess.StartTime.ToUniversalTime\(\).Ticks.ToString\(\) -ne \$OwnerCreated/)
    assert.match(inner,new RegExp('-OwnerId '+process.pid+' '))
    return inner.match(/-ResultDirectory '([^']+)'/)[1]
}
test('package activation hands off a process identity and cleanup checks its exact start time', async t => {
    let directory,interval
    t.after(()=>{clearInterval(interval);if(directory&&fs.existsSync(directory))fs.rmSync(directory,{recursive:true,force:true})})
    const app={family:'Microsoft.24183918CCDA_8wekyb3d8bbwe',appId:'MicrosoftRewards',ownerCreated:'639278299015076906',executable:'C:\\fixture\\app.exe'}
    const child=await driver.startPackagedApp(app,12345,{query:async source=>{
        assert.match(source,/Invoke-CommandInDesktopPackage/)
        directory=activationDirectory(source)
        fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify({pid:123,created:'639278299015076906'}))
        interval=setInterval(()=>{if(fs.existsSync(path.join(directory,'ack'))){clearInterval(interval);fs.rmSync(directory,{recursive:true,force:true})}},10)
    }})
    assert.equal(child.pid,123)
    assert.ok(!fs.existsSync(directory))
    await driver.stopOwnedApp(child,app.executable,async source=>{
        assert.match(source,/639278299015076906/)
        assert.match(source,/\$p\.Path -eq 'C:\\fixture\\app\.exe'/)
        assert.match(source,/taskkill\.exe/)
    })
    assert.match(driver.ownedPortCheck(child.pid,12345,child.created),/ROOT_REUSED/)
    assert.throws(()=>driver.ownedPortCheck(child.pid,12345,'bad'),/INVALID_PROCESS_START_TIME/)
})

test('package child failure and cancellation do not return a usable process or leave handshake files', async () => {
    const app={family:'fixture',appId:'fixture',ownerCreated:'639278299015076906',executable:'C:\\fixture\\app.exe'}
    for(const mode of ['failed','invalid','cancel']) {
        let directory;const abort=new AbortController()
        await assert.rejects(driver.startPackagedApp(app,12345,{signal:abort.signal,query:async source=>{
            directory=activationDirectory(source)
            if(mode==='cancel')abort.abort()
            else fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(mode==='failed'?{error:'Access denied'}:{pid:'wrong',created:'wrong'}))
        }}),new RegExp(mode==='failed'?'APP_PACKAGE_CHILD_FAILED':mode==='invalid'?'APP_PACKAGE_PROCESS_UNVERIFIED':'CANCELLED'))
        assert.ok(!fs.existsSync(directory))
    }
})

test('cleanup is idempotent when a PID was reused or the App is already gone', async () => {
    // A deliberately different start time must never terminate this test process.
    await driver.stopOwnedApp({pid:process.pid,created:'100000000000000000'},process.execPath)
    const {stdout}=await driver.windowsScript("$p=Get-Process -Id 2147483647 -ErrorAction SilentlyContinue; if(!$p){'gone'}")
    assert.equal(stdout.trim(),'gone')
    await driver.stopOwnedApp({pid:2147483647,created:'100000000000000000'},process.execPath)
})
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

test('a rotating profile ruid does not override the unchanged dashboard account identifier',()=>{
 const a={profile:{ruid:'old'},dashboard:{userStatus:{ePuid:'same-account'}}}
 const b={profile:{ruid:'new'},dashboard:{userStatus:{ePuid:'same-account'}}}
 assert.doesNotThrow(()=>cli.assertIdentity(cli.identity(a),cli.identity(b)))
 b.dashboard.userStatus.ePuid='different-account'
 assert.throws(()=>cli.assertIdentity(cli.identity(a),cli.identity(b)),/ACCOUNT_MISMATCH/)
})

test('standalone CLI defaults to all five tasks and honors an explicit diagnostic limit', () => {
    assert.equal(cli.options(['run']).limit, 5)
    assert.equal(cli.options(['run', '--limit=1']).limit, 1)
})

test('full pass processes all pending tasks in order and skips already completed ones', async () => {
    const items = [task(1, {complete:true,current:10}),task(2),task(3),task(4),task(5)]
    const clicked=[]
    const result=await core.execute({...opts, limit:cli.options(['run']).limit,
        read:async()=>snapshot(structuredClone(items)),
        click:async p=>{clicked.push(p.id);Object.assign(items.find(x=>x.id===p.id),{complete:true,current:10})}
    })
    assert.deepEqual(clicked,items.slice(1).map(p=>p.id))
    assert.equal(result.pending,0)
})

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
    assert.deepEqual(cli.options([]), { mode: 'check', limit: 5, account: null })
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

test('Chromium fixture: the signed-out marketing page is reported as a manual sign-in requirement', async t => {
    const { chromium } = require('patchright')
    if (!fs.existsSync(chromium.executablePath()))
        return t.skip('Installed Chromium unavailable; no download attempted')
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext()
    const html = `<!doctype html><meta charset="utf-8"><nav><a href="/signin">登录</a></nav><main><a href="/about">了解详细信息</a><button>登录</button></main>`
    await context.route('**/*', r =>
        new URL(r.request().url()).hostname === 'rewards.bing.com'
            ? r.fulfill({ contentType: 'text/html', body: html })
            : r.abort()
    )
    const page = await context.newPage()
    await page.goto('https://rewards.bing.com/about')
    await assert.rejects(driver.verifyAccount(page, 'alpha@example.test'), /APP_SIGNED_OUT/)
})

const AUTH_PAGES = {
    'rewards.bing.com/about':
        '<!doctype html><meta charset="utf-8"><a href="https://login.live.com/flow">登录</a>',
    'rewards.bing.com/external':
        '<!doctype html><meta charset="utf-8"><button id="dead">登录</button>',
    'rewards.bing.com/verify-about':
        '<!doctype html><meta charset="utf-8"><a href="https://login.live.com/verify">登录</a>',
    'rewards.bing.com/dashboard':
        '<!doctype html><meta charset="utf-8"><button aria-label="查看个人资料" onclick="document.querySelector(\'dialog\').showModal()">资料</button><dialog>alpha@example.test</dialog>',
    'login.live.com/flow':
        `<!doctype html><meta charset="utf-8"><div id="stage"></div><script>
const stage=document.getElementById('stage')
function emailStep(){stage.innerHTML='<input type="email" id="e"><button type="submit" onclick="toPassword();return false">下一步</button>'}
function toPassword(){if(document.getElementById('e').value==='alpha@example.test'){stage.innerHTML='<input type="password" id="p"><button type="submit" onclick="toConfirm();return false">登录</button>'}else{stage.innerHTML='<input type="email" id="e"><div id="usernameError">找不到该账户</div><button type="submit" onclick="toPassword();return false">下一步</button>'}}
function toConfirm(){if(document.getElementById('p').value==='pw-test'){stage.innerHTML='<button data-testid="primaryButton" onclick="done();return false">是</button>'}else{stage.innerHTML='<input type="password" id="p"><div id="passwordError">密码不正确</div><button type="submit" onclick="toConfirm();return false">登录</button>'}}
function done(){location.href='https://rewards.bing.com/dashboard'}
emailStep()
</script>`,
    'login.live.com/verify':
        '<!doctype html><meta charset="utf-8"><div>验证你的身份</div><div>请选择一种验证方式</div>'
}

async function authFixture(t) {
    const { chromium } = require('patchright')
    if (!fs.existsSync(chromium.executablePath())) return null
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext()
    await context.route('**/*', r => {
        const u = new URL(r.request().url())
        const body = AUTH_PAGES[u.hostname + u.pathname]
        return body ? r.fulfill({ contentType: 'text/html', body }) : r.abort()
    })
    return { browser, page: await context.newPage() }
}

test('login mode is a standalone entry and credential lookup matches only the selected account', t => {
    const auth = require('./auth.cjs')
    assert.equal(cli.options(['login']).mode, 'login')
    assert.throws(() => cli.options(['bogus']), /用法/)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-auth-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.writeFileSync(
        path.join(dir, '.env'),
        'ACCOUNT_1_EMAIL=Alpha@Example.test\nACCOUNT_1_PASSWORD="s3cret"\nACCOUNT_1_TOTP_SECRET=JBSWY3DPEHPK3PXP\nACCOUNT_2_EMAIL=beta@example.test\n'
    )
    const credential = auth.credentialFor('alpha@example.test', dir)
    assert.equal(credential.email, 'alpha@example.test')
    assert.equal(credential.password, 's3cret')
    assert.ok(credential.totp)
    assert.equal(auth.credentialFor('missing@example.test', dir), null)
    assert.equal(auth.credentialFor('beta@example.test', dir), null)
    assert.equal(auth.credentialFor('alpha@example.test', path.join(dir, 'nope')), null)
})

test('Chromium fixture: ensureSignedIn falls through cookie restore into the in-app credential flow', async t => {
    const auth = require('./auth.cjs')
    const setup = await authFixture(t)
    if (!setup) return t.skip('Installed Chromium unavailable; no download attempted')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-auth-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.writeFileSync(path.join(dir, '.env'), 'ACCOUNT_1_EMAIL=alpha@example.test\nACCOUNT_1_PASSWORD=pw-test\n')
    await setup.page.goto('https://rewards.bing.com/about')
    const result = await auth.ensureSignedIn(
        setup.page,
        { email: 'alpha@example.test', cookies: [] },
        { root: dir, log: () => {}, pause: async () => {} }
    )
    assert.equal(result.method, 'credentials')
})

test('Chromium fixture: in-app sign-in reports external hand-off, rejection and unknown pages without retrying blind', async t => {
    const auth = require('./auth.cjs')
    const setup = await authFixture(t)
    if (!setup) return t.skip('Installed Chromium unavailable; no download attempted')
    const page = setup.page
    const credential = { email: 'alpha@example.test', password: 'pw-test', totp: null }
    await page.goto('https://rewards.bing.com/external')
    await assert.rejects(
        auth.signIn(page, credential, { pause: async () => {}, formWaitMs: 60 }),
        /AUTO_LOGIN_EXTERNAL/
    )
    await page.goto('https://rewards.bing.com/about')
    await assert.rejects(
        auth.signIn(page, { ...credential, password: 'wrong' }, { pause: async () => {}, formWaitMs: 5000 }),
        /AUTO_LOGIN_REJECTED/
    )
    await page.goto('https://rewards.bing.com/verify-about')
    await assert.rejects(
        auth.signIn(page, credential, { pause: async () => {}, formWaitMs: 5000, flowDeadlineMs: 80 }),
        /AUTO_LOGIN_UNSUPPORTED_STATE/
    )
})

test('weekly quest pending requires unlocked, incomplete bing search anchors', () => {
    const model = require('../model.cjs')
    const child = (n, extra = {}) => ({
        id: `WW_pcchild${n}_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard`,
        title: `任务${n}`,
        href: 'https://www.bing.com/search?q=x&form=ML2Y2H',
        complete: false,
        locked: true,
        ...extra
    })
    const state = { quest: { id: 'q', children: [
        child(1, { locked: false }),
        child(2),
        child(3, { locked: false, complete: true }),
        child(4, { locked: false, href: 'https://apps.microsoft.com/detail/x' })
    ] } }
    const r = core.questReport(state)
    assert.deepEqual(r.pending.map(p => p.id), [child(1).id])
    assert.equal(r.done, 1)
    assert.equal(r.manual.length, 1)
    assert.equal(r.locked.length, 1)
    assert.equal(core.questReport({ quest: { children: [] } }).pending.length, 0)
    assert.equal(model.isQuestChildId(child(1).id), true)
    assert.equal(model.isQuestChildId('WW_Moreactivities_RewardsApp_offer_20260905_1'), false)
})

test('quest-only days keep the weekly card visible without daily offers', () => {
    const r = core.report(
        { balance: 100, more: [], quest: { id: 'q', children: [{ id: 'WW_pcchild1_urlreward_Sunday_RewardsApp_weekly_Exclusive_Septw4_2026_punchcard', complete: false, locked: false }] } },
        date
    )
    assert.match(r.text, /清单为空/)
    assert.match(core.report({ balance: 100, more: [] }, date).text, /未获取/)
})
