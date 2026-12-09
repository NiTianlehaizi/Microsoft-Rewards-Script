'use strict'
const { spawn, execFile } = require('node:child_process')
const { promisify } = require('node:util')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const runFile = promisify(execFile)
const { selectCard } = require('./core.cjs')
const { pause, guard } = require('./lifecycle.cjs')
const APP_NAME = 'Microsoft.24183918CCDA'
const backgroundPages = new WeakSet()
const BACKGROUND_ARGS = ['--hidden'] // Supported by the installed Microsoft Rewards MSIX startup manifest.

async function installedApp() {
    if (process.platform !== 'win32') throw new Error('WINDOWS_REQUIRED')
    const { stdout } = await runFile(
        'powershell.exe',
        [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$ErrorActionPreference='Stop'; $p=Get-AppxPackage -Name '${APP_NAME}'; if (@($p).Count -ne 1) {throw 'PACKAGE_NOT_UNIQUE'}; [PSCustomObject]@{location=$p.InstallLocation;publisher=$p.Publisher;version=[string]$p.Version;running=@(Get-Process -Name 'microsoft-rewards-desktop' -ErrorAction SilentlyContinue).Count} | ConvertTo-Json -Compress`
        ],
        { windowsHide: true, timeout: 10000 }
    )
    const app = JSON.parse(stdout.replace(/^\uFEFF/, ''))
    if (!app.publisher.startsWith('CN=Microsoft Corporation,')) throw new Error('APP_PUBLISHER_MISMATCH')
    const executable = path.join(app.location, 'microsoft-rewards-desktop.exe')
    if (!fs.existsSync(executable)) throw new Error('APP_NOT_INSTALLED')
    return { ...app, executable }
}

async function freePort() {
    const s = net.createServer()
    await new Promise((resolve, reject) => {
        s.once('error', reject)
        s.listen(0, '127.0.0.1', resolve)
    })
    const port = s.address().port
    await new Promise(resolve => s.close(resolve))
    return port
}

function ownedPortCheck(pid, port) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(port) || port < 1 || port > 65535)
        throw Error('INVALID_PROCESS_OR_PORT')
    // Only accept a loopback listener in the process tree we just launched. No arbitrary CDP attachments.
    return `$ErrorActionPreference='Stop'; $all=Get-CimInstance Win32_Process; $map=@{}; foreach($p in $all){$map[[int]$p.ProcessId]=$p}; $root=$map[${pid}]; if(!$root){throw 'ROOT_EXITED'}; $ids=[System.Collections.Generic.HashSet[int]]::new(); [void]$ids.Add(${pid}); do{$added=$false; foreach($p in $all){$parent=$map[[int]$p.ParentProcessId]; if($parent -and $p.CreationDate -ge $parent.CreationDate -and $ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)){$added=$true}}}while($added); $listeners=@(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue); if(!$listeners.Count){throw 'NO_LISTENER'}; foreach($l in $listeners){if($l.LocalAddress -notin @('127.0.0.1','::1') -or !$ids.Contains([int]$l.OwningProcess)){throw 'UNTRUSTED_LISTENER'}}; 'OK'`
}

function trustedPage(url) {
    try {
        const u = new URL(url)
        return (
            u.protocol === 'https:' &&
            ['rewards.bing.com', 'rewards.microsoft.com'].includes(u.hostname) &&
            !u.username &&
            !u.password
        )
    } catch {
        return false
    }
}

async function launch({ signal } = {}) {
    guard(signal)
    const app = await installedApp()
    if (app.running) throw new Error('CLOSE_EXISTING_REWARDS_APP')
    if (process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS || process.env.WEBVIEW2_USER_DATA_FOLDER)
        throw new Error('EXISTING_WEBVIEW_ENV')
    const port = await freePort()
    guard(signal)
    const child = spawn(app.executable, BACKGROUND_ARGS, {
        cwd: app.location,
        windowsHide: true,
        stdio: 'ignore',
        env: {
            ...process.env,
            WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`
        }
    })
    let spawnFailure = false,
        browser,
        closePromise
    child.on('error', () => {
        spawnFailure = true
    })
    const close = () =>
        (closePromise ||= (async () => {
            // No global browser kill: this is exclusively the new child process owned by this invocation.
            if (child.pid && child.exitCode === null && child.signalCode === null) {
                try {
                    await runFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
                        windowsHide: true,
                        timeout: 10000
                    })
                } catch {
                    console.error('请手动退出刚才由模块启动的 Rewards 应用，确保临时调试端口关闭。')
                }
            }
            if (browser) await browser.close().catch(() => {})
        })())
    const cancel = () => {
        void close()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    const cleanup = async () => {
        signal?.removeEventListener('abort', cancel)
        await close()
    }
    try {
        let ready = false
        for (let i = 0; i < 40; i++) {
            guard(signal)
            if (spawnFailure || child.exitCode !== null) throw new Error('APP_LAUNCH_FAILED')
            try {
                const r = await fetch(`http://127.0.0.1:${port}/json/version`, {
                    signal: AbortSignal.timeout(700),
                    redirect: 'error'
                })
                if (r.ok) {
                    ready = true
                    break
                }
            } catch {}
            await pause(500, signal)
        }
        if (!ready) throw new Error('WEBVIEW_CDP_UNAVAILABLE')
        await runFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', ownedPortCheck(child.pid, port)],
            { windowsHide: true, timeout: 10000 }
        )
        const { chromium } = require('patchright') // Existing upstream dependency; no npm/package changes.
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10000 })
        guard(signal)
        let page
        for (let i = 0; i < 20; i++) {
            const pages = browser
                .contexts()
                .flatMap(c => c.pages())
                .filter(p => trustedPage(p.url()))
            if (pages.length > 1) throw new Error('APP_PAGE_NOT_UNIQUE')
            if (pages.length === 1) {
                page = pages[0]
                break
            }
            await pause(500, signal)
        }
        if (!page) throw new Error('APP_PAGE_OR_LOGIN_UNAVAILABLE')
        page.setDefaultTimeout(8000)
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 })
        guard(signal)
        backgroundPages.add(page)
        // No cookies, tokens, identity headers, device fingerprint or application JS are altered.
        return { page, cleanup, version: app.version }
    } catch (e) {
        await cleanup()
        throw e
    }
}

async function cards(page) {
    if (!trustedPage(page.url())) throw new Error('APP_PAGE_OR_LOGIN_UNAVAILABLE')
    return page.locator('a,button,[role="link"],[role="button"]').evaluateAll(nodes =>
        nodes.map((el, index) => {
            const r = el.getBoundingClientRect(),
                style = getComputedStyle(el)
            const text = el.innerText || el.textContent || ''
            const ids = ['data-offerid', 'data-offer-id', 'id'].map(a => el.getAttribute(a)).filter(Boolean)
            try {
                for (const v of new URL(el.href, location.href).searchParams.values()) ids.push(v)
            } catch {}
            return {
                index,
                ids,
                target: el.getAttribute('target') || '',
                destination: el.href ? new URL(el.href, location.href).origin + new URL(el.href, location.href).pathname : null,
                protocol: el.href ? new URL(el.href, location.href).protocol : null,
                titles: [
                    text.trim(),
                    ...Array.from(el.querySelectorAll('h1,h2,h3,h4,p,span,[role="heading"]')).map(x =>
                        (x.textContent || '').trim()
                    )
                ],
                visible: r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none',
                disabled: el.matches(':disabled,[aria-disabled="true"]'),
                locked: /锁定|解锁|\blocked\b|\bunlock\b/i.test(text),
                complete: /已完成|\bcompleted\b/i.test(text)
            }
        })
    )
}

async function clickTask(page, task) {
    if (!trustedPage(page.url())) throw new Error('APP_PAGE_OR_LOGIN_UNAVAILABLE')
    // Navigate only through the application's existing Earn link if not already there.
    if (!/\/(earn|dashboard)(\/|$)/.test(new URL(page.url()).pathname)) throw new Error('OPEN_EARN_PAGE_REQUIRED')
    const candidates = await cards(page)
    const index = selectCard(candidates, task)
    const candidate = candidates.find(c => c.index === index)
    if (backgroundPages.has(page)) assertBackgroundCard(candidate)
    const locator = await page.locator('a,button,[role="link"],[role="button"]').nth(index).elementHandle()
    if (!locator) throw Error('APP_PAGE_CHANGED')
    try {
        await locator.click({ trial: true })
        // Re-read after scrolling/actionability checks, so a changed card list cannot shift the chosen index.
        if (selectCard(await cards(page), task) !== index) throw new Error('APP_PAGE_CHANGED')
        if (backgroundPages.has(page) && candidate.target === '_blank') {
            const { allowedTarget, createContainer } = require('./hidden-target.cjs')
            const destination = await locator.getAttribute('href')
            if (!allowedTarget(destination)) throw Error('HIDDEN_TARGET_UNSUPPORTED')
            const container = await createContainer()
            try {
                const monitor = await clickWithoutNavigation(page, locator)
                const hiddenTarget = await container.load(destination)
                console.log(`隐藏目标页：HTTP ${hiddenTarget.status}；最终域名 ${hiddenTarget.finalHost}；正文 ${hiddenTarget.bodyCharacters} 字符；搜索结果容器 ${hiddenTarget.resultContainers}。`)
                // DOM visibility is diagnostic, not the Rewards completion criterion.
                // The caller independently verifies official task completion and points.
                return { ...monitor, hiddenTarget }
            } finally { await container.close() }
        }
        await locator.click({ timeout: 8000 })
    } finally {
        await locator.dispose()
    }
}

function assertBackgroundCard(card) {
    // Observed Bing search anchors use the scoped navigation cancellation below.
    // Other new-window links and unknown/custom-JS buttons remain unsupported.
    if (card?.target === '_blank' && card.protocol === 'https:' && card.destination === 'https://www.bing.com/search') return
    if (!card || !['', '_self'].includes(card.target) || card.protocol !== 'https:')
        throw Error('BACKGROUND_TASK_UNSUPPORTED')
}

// Cancel only the selected anchor's browser navigation. The official event handlers
// still run; no activity requests, credentials or completion state are manufactured.
async function clickWithoutNavigation(page, element) {
    const state = await element.evaluateHandle(el => {
        const state = { suppressed: 0 }
        const stopNavigation = event => { event.preventDefault(); state.suppressed++ }
        el.addEventListener('click', stopNavigation, { capture: true })
        state.cleanup = () => el.removeEventListener('click', stopNavigation, { capture: true })
        return state
    })
    const statuses = []
    let newPages = 0
    const onPage = () => { newPages++ }
    const onResponse = response => {
        if (trustedPage(response.url()) && response.request().method() === 'POST') statuses.push(response.status())
    }
    page.context().on('page', onPage)
    page.on('response', onResponse)
    try {
        await element.click({ timeout: 8000 })
        await pause(1500)
        const suppressed = await state.evaluate(s => s.suppressed)
        if (!suppressed || newPages || !trustedPage(page.url())) throw Error('BACKGROUND_NAVIGATION_UNVERIFIED')
        return { navigationSuppressed: suppressed, newPages, officialPostStatuses: statuses }
    } finally {
        page.context().off('page', onPage)
        page.off('response', onResponse)
        await state.evaluate(s => s.cleanup()).catch(() => {})
        await state.dispose()
    }
}

function emailMatches(text, email) {
    const emails = [...new Set((text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || []).map(e => e.toLowerCase()))]
    return emails.length === 1 && emails[0] === email.toLowerCase()
}
async function verifyAccount(page, email) {
    if (!trustedPage(page.url())) throw Error('APP_PAGE_OR_LOGIN_UNAVAILABLE')
    // Observed official account panel. This opens profile details, never a login or credential form.
    const profile = page.getByRole('button', { name: '查看个人资料', exact: true })
    if ((await profile.count()) !== 1) throw Error('ACCOUNT_ID_UNAVAILABLE')
    await profile.click().catch(() => { throw Error('ACCOUNT_PROFILE_CLICK_FAILED') })
    const dialog = page.getByRole('dialog')
    await dialog.waitFor({ state: 'visible' }).catch(() => { throw Error('ACCOUNT_DIALOG_OPEN_FAILED') })
    if ((await dialog.count()) !== 1) throw Error('ACCOUNT_ID_UNAVAILABLE')
    // Visibility can precede profile data hydration. Empty/loading is not a different account.
    let text = ''
    for (let i = 0; i < 16; i++) {
        text = await dialog.innerText()
        if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text)) break
        await pause(250)
    }
    const hasEmail = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text)
    const matched = emailMatches(text, email)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' }).catch(() => { throw Error('ACCOUNT_DIALOG_CLOSE_FAILED') })
    if (!hasEmail) throw Error('ACCOUNT_ID_UNAVAILABLE')
    if (!matched) throw Error('ACCOUNT_MISMATCH')
}
async function earnPage(page) {
    if (!trustedPage(page.url())) throw Error('APP_PAGE_OR_LOGIN_UNAVAILABLE')
    if (new URL(page.url()).pathname === '/earn') return page.url()
    const links = await page
        .locator('a[href]')
        .filter({ hasText: '积分赚取' })
        .evaluateAll(es => es.map(e => e.href))
    const targets = [...new Set(links.filter(url => trustedPage(url) && new URL(url).pathname === '/earn'))]
    if (targets.length !== 1) throw Error('OPEN_EARN_PAGE_REQUIRED')
    await page.goto(targets[0], { waitUntil: 'domcontentloaded', timeout: 15000 })
    return page.url()
}
module.exports = {
    installedApp,
    BACKGROUND_ARGS,
    assertBackgroundCard,
    trustedPage,
    ownedPortCheck,
    launch,
    cards,
    clickTask,
    clickWithoutNavigation,
    emailMatches,
    verifyAccount,
    earnPage
}
