'use strict'
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const os = require('node:os')
const runFile = promisify(execFile)
const { selectCard } = require('./core.cjs')
const { pause, guard } = require('./lifecycle.cjs')
const APP_NAME = 'Microsoft.24183918CCDA'
const backgroundPages = new WeakSet()
const BACKGROUND_ARGS = ['--hidden'] // Supported by the installed Microsoft Rewards MSIX startup manifest.

async function windowsScript(script, { timeout = 10000, stage = 'APP_WINDOWS_COMMAND_FAILED', run = runFile } = {}) {
    // Windows PowerShell must discover its own Windows modules, not inherited PowerShell 7 modules.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))
    const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const source = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " + script
    try {
        return await run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source,'utf16le').toString('base64')], {windowsHide:true,timeout,env})
    } catch (error) {
        require('../diagnostics.cjs').write('APP_WINDOWS_COMMAND_FAILED '+JSON.stringify({stage,code:error.code,signal:error.signal,killed:error.killed,stderr:String(error.stderr || '').slice(0,4000),stdout:String(error.stdout || '').slice(0,1000)}))
        throw Object.assign(Error(stage),{cause:error})
    }
}

async function installedApp({ query = windowsScript } = {}) {
    if (process.platform !== 'win32') throw new Error('WINDOWS_REQUIRED')
    const { stdout } = await query(
        `$p=Get-AppxPackage -Name '${APP_NAME}'; if (@($p).Count -ne 1) {throw 'PACKAGE_NOT_UNIQUE'}; $m=Get-AppxPackageManifest -Package $p.PackageFullName; $a=@($m.Package.Applications.Application | Where-Object {$_.Executable -eq 'microsoft-rewards-desktop.exe'}); if($a.Count -ne 1){throw 'APP_MANIFEST_NOT_UNIQUE'}; [PSCustomObject]@{location=$p.InstallLocation;publisher=$p.Publisher;version=[string]$p.Version;family=[string]$p.PackageFamilyName;appId=[string]$a[0].Id;ownerCreated=(Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().Ticks.ToString();running=@(Get-Process -Name 'microsoft-rewards-desktop' -ErrorAction SilentlyContinue).Count} | ConvertTo-Json -Compress`,
        {stage:'APP_PACKAGE_QUERY_FAILED'}
    )
    let app
    try { app=JSON.parse(stdout.replace(/^\uFEFF/, '')) }
    catch(error) { require('../diagnostics.cjs').write('APP_PACKAGE_RESPONSE_INVALID '+JSON.stringify({stdout:String(stdout).slice(0,1000)}));throw Object.assign(Error('APP_PACKAGE_RESPONSE_INVALID'),{cause:error}) }
    if(typeof app.publisher!=='string' || typeof app.location!=='string' || !app.location || typeof app.version!=='string' || !Number.isInteger(app.running) || app.running<0)throw Error('APP_PACKAGE_RESPONSE_INVALID')
    if (!app.publisher.startsWith('CN=Microsoft Corporation,')) throw new Error('APP_PUBLISHER_MISMATCH')
    if (app.family !== APP_NAME + '_8wekyb3d8bbwe' || !/^[A-Za-z][A-Za-z0-9_.-]{0,100}$/.test(app.appId || '')) throw Error('APP_PACKAGE_RESPONSE_INVALID')
    if (!/^\d{17,20}$/.test(app.ownerCreated || '')) throw Error('APP_PACKAGE_RESPONSE_INVALID')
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

function ownedPortCheck(pid, port, created = null) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(port) || port < 1 || port > 65535)
        throw Error('INVALID_PROCESS_OR_PORT')
    if (created !== null && !/^\d{17,20}$/.test(created)) throw Error('INVALID_PROCESS_START_TIME')
    // Only accept a loopback listener in the process tree we just launched. No arbitrary CDP attachments.
    const owner = created ? `if((Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks.ToString() -ne '${created}'){throw 'ROOT_REUSED'};` : ''
    return `$ErrorActionPreference='Stop'; ${owner} $all=Get-CimInstance Win32_Process; $map=@{}; foreach($p in $all){$map[[int]$p.ProcessId]=$p}; $root=$map[${pid}]; if(!$root){throw 'ROOT_EXITED'}; $ids=[System.Collections.Generic.HashSet[int]]::new(); [void]$ids.Add(${pid}); do{$added=$false; foreach($p in $all){$parent=$map[[int]$p.ParentProcessId]; if($parent -and $p.CreationDate -ge $parent.CreationDate -and $ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)){$added=$true}}}while($added); $listeners=@(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue); if(!$listeners.Count){throw 'NO_LISTENER'}; foreach($l in $listeners){if($l.LocalAddress -notin @('127.0.0.1','::1') -or !$ids.Contains([int]$l.OwningProcess)){throw 'UNTRUSTED_LISTENER'}}; 'OK'`
}

const psQuote = value => "'" + String(value).replaceAll("'", "''") + "'"
function processOwner(value) {
    return Number.isSafeInteger(value?.pid) && value.pid > 0 && /^\d{17,20}$/.test(value.created || '')
}
async function stopOwnedApp(child, executable, query = windowsScript) {
    if (!processOwner(child)) throw Error('INVALID_PROCESS_OR_PORT')
    // The broker is the application's parent. Retain its exact start time, not a stale PID alone.
    await query(`$p=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if($p -and $p.StartTime.ToUniversalTime().Ticks.ToString() -eq '${child.created}' -and $p.Path -eq ${psQuote(executable)}){ & "$env:SystemRoot\\System32\\taskkill.exe" /PID ${child.pid} /T /F | Out-Null; if($LASTEXITCODE -ne 0){throw 'APP_CLEANUP_FAILED'}}; 'OK'`, {stage:'APP_CLEANUP_FAILED'})
}
async function startPackagedApp(app, port, {signal, query = windowsScript} = {}) {
    guard(signal)
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error('INVALID_PROCESS_OR_PORT')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-app-launch-'))
    const result = path.join(directory, 'result.json')
    let child, acknowledged = false
    try {
        const helper = fs.readFileSync(path.join(__dirname,'launch-package.ps1'),'utf8').replace(/^\uFEFF/,'')
        const script = `& {\n${helper}\n} -Executable ${psQuote(app.executable)} -Port ${port} -ResultDirectory ${psQuote(directory)} -OwnerId ${process.pid} -OwnerCreated ${psQuote(app.ownerCreated)} -OwnerExecutable ${psQuote(process.execPath)}`
        const args = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + Buffer.from(script,'utf16le').toString('base64')
        const shell = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
        // Direct CreateProcess on the installed MSIX exe can fail with EPERM. Use Windows' package
        // context, then set WebView2 variables only in that invocation's hidden child process.
        await query(`Invoke-CommandInDesktopPackage -PackageFamilyName ${psQuote(app.family)} -AppId ${psQuote(app.appId)} -Command ${psQuote(shell)} -Args ${psQuote(args)}`, {stage:'APP_PACKAGE_ACTIVATION_FAILED'})
        for (let attempt = 0; attempt < 60; attempt++) {
            guard(signal)
            if (fs.existsSync(result)) {
                child = JSON.parse(fs.readFileSync(result,'utf8').replace(/^\uFEFF/,''))
                if (child.error) {
                    require('../diagnostics.cjs').write('APP_PACKAGE_CHILD_FAILED '+JSON.stringify(child))
                    throw Error('APP_PACKAGE_CHILD_FAILED')
                }
                if (!processOwner(child)) throw Error('APP_PACKAGE_PROCESS_UNVERIFIED')
                guard(signal)
                fs.writeFileSync(path.join(directory,'ack'),'owned',{flag:'wx'})
                // The helper acknowledges ownership by removing its handshake directory.
                for(let wait=0;wait<20 && fs.existsSync(directory);wait++)await pause(100,signal)
                if(fs.existsSync(directory))throw Error('APP_PACKAGE_HANDOFF_TIMEOUT')
                acknowledged = true
                return child
            }
            await pause(250,signal)
        }
        throw Error('APP_PACKAGE_ACTIVATION_TIMEOUT')
    } finally {
        // Before the handshake the package helper owns cleanup; after it the caller owns cleanup.
        if (!acknowledged) {
            if (processOwner(child)) await stopOwnedApp(child,app.executable,query).catch(()=>{})
            if (fs.existsSync(directory)) {
                // This is exactly the directory just created by mkdtemp, never an external path.
                if (path.dirname(directory)!==os.tmpdir() || !path.basename(directory).startsWith('rewards-app-launch-'))throw Error('APP_LAUNCH_TEMP_PATH_INVALID')
                fs.rmSync(directory,{recursive:true,force:true})
            }
        }
        // The helper removes this directory after seeing ack/cancel, including on a parent crash.
    }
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

// A leftover Rewards instance holds the WebView2 user data folder, so this run's
// temporary debug port could not open while it lives. Sign-in state is stored in
// that folder's profile and survives a close, so exit the instances and continue.
async function closeRunningInstances(count, signal) {
    console.log(
        `检测到 ${count} 个正在运行的 Rewards 应用实例；先完全退出它们（登录态保存在应用数据里，不会丢失），再启动本次隐藏实例。`
    )
    await runFile('taskkill.exe', ['/IM', 'microsoft-rewards-desktop.exe', '/T', '/F'], {
        windowsHide: true,
        timeout: 15000
    }).catch(() => {})
    for (let i = 0; i < 10; i++) {
        guard(signal)
        const current = await installedApp().catch(() => null)
        if (!current || !current.running) return
        await pause(500, signal)
    }
    throw new Error('REWARDS_APP_IN_USE')
}

async function launchErrorCode(code) {
    const current = await installedApp().catch(() => null)
    return current && current.running ? 'REWARDS_APP_IN_USE' : code
}

async function launch({ signal } = {}) {
    guard(signal)
    const step = name => require('../diagnostics.cjs').write('APP_LAUNCH_STEP '+name)
    step('package-query')
    const app = await installedApp()
    if (app.running) await closeRunningInstances(app.running, signal)
    if (process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS || process.env.WEBVIEW2_USER_DATA_FOLDER)
        throw new Error('EXISTING_WEBVIEW_ENV')
    step('allocate-port')
    const port = await freePort()
    guard(signal)
    step('spawn')
    const child = await startPackagedApp(app, port, {signal})
    let browser,
        closePromise
    const close = () =>
        (closePromise ||= (async () => {
            // No global browser kill: this is exclusively the new child process owned by this invocation.
            if (child.pid) {
                try {
                    await stopOwnedApp(child, app.executable)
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
        if (!ready) throw new Error(await launchErrorCode('WEBVIEW_CDP_UNAVAILABLE'))
        step('listener-ownership')
        await windowsScript(ownedPortCheck(child.pid, port, child.created), {stage:'APP_LISTENER_OWNERSHIP_FAILED'})
        step('attach-webview')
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
                ariaLabel: el.getAttribute('aria-label') || '',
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
    let candidates, index
    // Earn navigation can finish before the official task list is hydrated.
    // Re-read only; no click occurs until a unique, usable card is present.
    for (let attempt = 0; attempt < 20; attempt++) {
        candidates = await cards(page)
        try { index = selectCard(candidates, task); break }
        catch (error) {
            if (error.message !== 'CARD_NOT_UNIQUE' || attempt === 19) throw error
            await pause(250)
        }
    }
    const candidate = candidates.find(c => c.index === index)
    if (candidate.disabled || candidate.locked) throw Error('APP_CARD_LOCKED_OR_DISABLED')
    if (candidate.complete) throw Error('APP_CARD_ALREADY_COMPLETE_REFRESH_REQUIRED')
    if (backgroundPages.has(page)) assertBackgroundCard(candidate)
    const locator = await page.locator('a,button,[role="link"],[role="button"]').nth(index).elementHandle()
    if (!locator) throw Error('APP_PAGE_CHANGED')
    try {
        await locator.click({ trial: true })
        // Re-read after scrolling/actionability checks, so a changed card list cannot shift the chosen index.
        if (selectCard(await cards(page), task) !== index) throw new Error('APP_PAGE_CHANGED')
        if (backgroundPages.has(page) && candidate.target === '_blank')
            return await clickWithoutNavigation(page, locator)
        await locator.click({ timeout: 8000 })
    } finally {
        await locator.dispose()
    }
}

function assertBackgroundCard(card) {
    // Observed Bing search anchors use the scoped navigation cancellation below.
    // Other new-window links and unknown/custom-JS buttons remain unsupported.
    if (card?.target === '_blank' && card.protocol === 'https:' && require('../quest-policy.cjs').supportedTarget(card.destination)) return
    if (!card || !['', '_self'].includes(card.target) || card.protocol !== 'https:')
        throw Error('BACKGROUND_TASK_UNSUPPORTED')
}

// Weekly quest children carry no offer id attribute; the unlocked one renders as a single
// anchor whose aria label is "10 分, <任务名>". Require exactly one visible match so a
// renamed or duplicated label stops the run instead of clicking a guess.
async function clickQuestChild(page, task) {
    if (!trustedPage(page.url())) throw new Error('APP_PAGE_OR_LOGIN_UNAVAILABLE')
    if (!/\/(earn|dashboard)(\/|$)/.test(new URL(page.url()).pathname)) throw new Error('OPEN_EARN_PAGE_REQUIRED')
    const title = String(task.title || '')
    if (!title) throw new Error('CARD_NOT_UNIQUE')
    let candidates, index = -1
    for (let attempt = 0; attempt < 20; attempt++) {
        candidates = await cards(page)
        const matched = candidates.filter(c => c.visible && c.ariaLabel.includes(title))
        if (matched.length === 1) { index = matched[0].index; break }
        if (matched.length > 1) throw new Error('CARD_NOT_UNIQUE')
        if (attempt === 19) throw new Error('QUEST_CARD_NOT_FOUND')
        await pause(250)
    }
    const candidate = candidates.find(c => c.index === index)
    if (candidate.disabled || candidate.locked) throw Error('APP_CARD_LOCKED_OR_DISABLED')
    if (candidate.complete) throw Error('APP_CARD_ALREADY_COMPLETE_REFRESH_REQUIRED')
    if (backgroundPages.has(page)) assertBackgroundCard(candidate)
    const locator = await page.locator('a,button,[role="link"],[role="button"]').nth(index).elementHandle()
    if (!locator) throw Error('APP_PAGE_CHANGED')
    try {
        await locator.click({ trial: true })
        // Re-read after scrolling/actionability checks, so a changed card list cannot shift the chosen index.
        const recheck = (await cards(page)).filter(c => c.visible && c.ariaLabel.includes(title))
        if (recheck.length !== 1 || recheck[0].index !== index) throw new Error('APP_PAGE_CHANGED')
        if (recheck[0].disabled || recheck[0].locked) throw Error('APP_CARD_LOCKED_OR_DISABLED')
        if (recheck[0].complete) throw Error('APP_CARD_ALREADY_COMPLETE_REFRESH_REQUIRED')
        if (backgroundPages.has(page) && candidate.target === '_blank')
            return await clickWithoutNavigation(page, locator)
        await locator.click({ timeout: 8000 })
    } finally {
        await locator.dispose()
    }
}

// Punch-card parents on the App's own task list. The App renders each card as a container whose text
// reads "name / N/M 任务 / expiry" and whose inner anchor points at /earn/quest/<id>, so the container
// is what carries both the card name and the completion text. Fall back to the interactive query for
// builds that only expose card links. Read-only in both paths; nothing here clicks.
async function questCards(page) {
    if (!trustedPage(page.url())) throw new Error('APP_PAGE_OR_LOGIN_UNAVAILABLE')
    // Read the parent anchors themselves. Scanning only their descendant divs loses the href
    // (the anchor is an ancestor), which previously hid App-only cards and made titles guess IDs.
    const linked = await page.locator('a[href]').evaluateAll(nodes => nodes.flatMap(el => {
        const url = new URL(el.href, location.href)
        if (url.origin !== location.origin || !/^\/earn\/quest\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return []
        const rect = el.getBoundingClientRect(), style = getComputedStyle(el)
        if (!rect.width || !rect.height || style.visibility === 'hidden' || style.display === 'none') return []
        return [{ index: 0, ids: [url.pathname.split('/').filter(Boolean).at(-1)],
            destination: url.origin + url.pathname.replace(/\/$/, ''), ariaLabel: el.getAttribute('aria-label') || '',
            titles: [(el.innerText || '').trim()], visible: true, punchcard: true }]
    }))
    const scanned = await page
        .evaluate(() => {
            const out = []
            for (const el of document.querySelectorAll('div,li,section,article')) {
                const text = (el.innerText || '').trim()
                const hits = text.match(/\d+\s*\/\s*\d+\s*个?\s*任务/g)
                // A container holding two cards would report the wrong number for both; skip it.
                if (!hits || hits.length !== 1 || text.length > 400) continue
                const anchor = el.matches('a[href]') ? el : el.querySelector('a[href]')
                let destination = null
                try {
                    const href = anchor?.href
                    if (href) destination = new URL(href, location.href).origin + new URL(href, location.href).pathname
                } catch {}
                out.push({
                    index: out.length,
                    ids: [],
                    destination,
                    ariaLabel: el.getAttribute('aria-label') || '',
                    titles: [text],
                    visible: true,
                    // 任务卡的特征：应用在卡片上写「到期日期 …」；每日任务区块的条目没有。
                    punchcard: /到期日期|expires?\b/i.test(text)
                })
            }
            return out
        })
        .catch(() => [])
    // 只保留卡片本身：先按「到期日期」筛，再按「卡名 + N/M 任务」指纹去重 —— 同一张卡的祖先/后代
    // 容器都会命中，指纹相同就只留文本最短的那个（最接近卡片根）。
    const cardsOnly = scanned.filter(c => c.punchcard)
    const fallback = cardsOnly.length ? cardsOnly : scanned
    // Keep unlinked containers too, so an unfamiliar card is reported instead of disappearing.
    const candidates = [...linked, ...fallback.filter(c => !linked.some(a =>
        a.titles[0].replace(/\s+/g, ' ').includes(c.titles[0].replace(/\s+/g, ' '))))]
    const signature = card => {
        const text = card.titles[0].replace(/\s+/g, ' ')
        const hit = text.match(/\d+\s*\/\s*\d+\s*个?\s*任务/)
        return `${text.split(/\d+\s*\/\s*\d+\s*个?\s*任务/)[0].trim().slice(0, 60)}|${hit ? hit[0].replace(/\s+/g, '') : ''}`
    }
    const byCard = new Map()
    for (const card of candidates) {
        const key = card.destination ? `d:${card.destination}` : `t:${signature(card)}`
        const prior = byCard.get(key)
        if (!prior || card.titles[0].length < prior.titles[0].length) byCard.set(key, card)
    }
    const containers = [...byCard.values()]
    if (containers.length) return containers
    const all = await cards(page)
    return all.filter(
        c =>
            c.visible &&
            ((c.destination && /\/earn\/quest\//.test(c.destination)) ||
                (c.ids || []).some(id => /pcparent|punchcard/i.test(String(id))) ||
                /pcparent|punchcard/i.test(c.ariaLabel || ''))
    )
}

// Some App builds expose parent cards as JS navigation buttons. Follow only an exact,
// unique parent-card control, then read its official canonical URL; never infer an ID.
async function followQuestCard(page, card) {
    if (!trustedPage(page.url()) || !/到期日期|expires?\b/i.test(card.titles?.[0] || '')) return null
    const clean = text => String(text || '').replace(/\s+/g, ' ').trim()
    const wanted = clean(card.titles?.[0])
    const candidates = (await cards(page)).filter(c => c.visible && ['', '_self'].includes(c.target) &&
        clean(c.titles?.[0]) === wanted && !c.disabled && !c.locked)
    if (candidates.length !== 1) return null
    await page.locator('a,button,[role="link"],[role="button"]').nth(candidates[0].index).click({ timeout: 8000 })
    await page.waitForURL(u => trustedPage(u.href) && /^\/earn\/quest\/[A-Za-z0-9_-]+\/?$/.test(u.pathname), { timeout: 8000 })
    return page.url()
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
async function verifyAccount(page, email, { timeout = 10000 } = {}) {
    if (!trustedPage(page.url())) throw Error('APP_PAGE_OR_LOGIN_UNAVAILABLE')
    // Observed official account panel. This opens profile details, never a login or credential form.
    const candidates = page.getByRole('button', { name: /(?:查看个人资料|View profile)\s*$/i })
    const profile = candidates.and(page.locator(':visible'))
    const deadlineProfile=Date.now()+timeout
    let count=0,stable=0
    do {
        count=await profile.count()
        stable=count===1?stable+1:0
        if(stable>=2)break
        await pause(200)
    }while(Date.now()<deadlineProfile)
    require('../diagnostics.cjs').write('ACCOUNT_PROFILE_CANDIDATES '+JSON.stringify({total:await candidates.count(),visible:count}))
    const appeared = count>0
    if (!appeared) {
        // 2026-09-25: the app (auto-updated 1.3.0.0 → 1.6.0.0) served its signed-out marketing page,
        // so the account panel never appeared and the generic "not ready" hid the actual fix. Only a
        // manual sign-in inside the app resolves that state; this module never handles credentials.
        const signedOut = await page
            .locator('a,button,[role="button"]')
            .filter({ hasText: /^\s*登录\s*$/ })
            .first()
            .isVisible()
            .catch(() => false)
        throw Error(signedOut ? 'APP_SIGNED_OUT' : 'ACCOUNT_PROFILE_NOT_READY')
    }
    if (count !== 1) throw Error('ACCOUNT_PROFILE_AMBIGUOUS')
    if ((await profile.getAttribute('aria-expanded')) !== 'true')
        await profile.click().catch(() => { throw Error('ACCOUNT_PROFILE_CLICK_FAILED') })
    // React Aria uses a dialog today; other builds expose a menu/popover or an aria-controls
    // target. Read only visible account overlays, never an unrelated email in the page body.
    const panelState = () => profile.evaluate(button => {
        const visible = el => {
            const r = el.getBoundingClientRect(), s = getComputedStyle(el)
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'
        }
        const controlled = (button.getAttribute('aria-controls') || '').split(/\s+/).map(id => document.getElementById(id)).filter(Boolean)
        const panels = [...new Set([...controlled, ...document.querySelectorAll(
            'dialog,[role="dialog"],[role="menu"],[popover],[data-radix-popper-content-wrapper],[data-overlay-container]'
        )])].filter(el => visible(el) && !el.contains(button))
        return { opened: panels.length > 0, texts: [...new Set(panels.map(el => el.innerText || ''))] }
    })
    let text = '', opened = false
    const deadline = Date.now() + timeout
    do {
        const state = await panelState()
        opened ||= state.opened
        const texts = state.texts.filter(t => /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(t))
        if (texts.length) { text = texts.join('\n'); break }
        await pause(250)
    } while (Date.now() < deadline)
    if (!opened) throw Error('ACCOUNT_DIALOG_OPEN_FAILED')
    const hasEmail = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text)
    const matched = emailMatches(text, email)
    await page.keyboard.press('Escape')
    if ((await profile.getAttribute('aria-expanded')) === 'true') await profile.click()
    const closed = await page.waitForFunction(() => ![...document.querySelectorAll('dialog,[role="dialog"],[role="menu"],[popover]')]
        .some(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && /@/.test(el.innerText || '') }),
        null, { timeout }).then(() => true).catch(() => false)
    if (!closed) throw Error('ACCOUNT_DIALOG_CLOSE_FAILED')
    if (!hasEmail) throw Error('ACCOUNT_EMAIL_NOT_READY')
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
    startPackagedApp,
    stopOwnedApp,
    windowsScript,
    installedApp,
    BACKGROUND_ARGS,
    assertBackgroundCard,
    trustedPage,
    ownedPortCheck,
    launch,
    cards,
    questCards,
    followQuestCard,
    clickTask,
    clickQuestChild,
    clickWithoutNavigation,
    emailMatches,
    verifyAccount,
    earnPage
}
