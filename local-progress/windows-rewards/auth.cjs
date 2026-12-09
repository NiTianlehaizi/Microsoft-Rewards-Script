'use strict'
// Sign-in recovery for the official Rewards app's own WebView2 session (user-approved
// 2026-09-25, after the 1.6.0.0 update left the app on its signed-out marketing page).
// This module is the only place in windows-rewards that reads .env credentials; values
// are never printed, logged or written anywhere. Order: restore the script's saved
// desktop cookies first (no credentials involved), then fall back to an in-app
// login.live.com flow driven with the stored email/password.
const fs = require('node:fs')
const path = require('node:path')
const { pause } = require('./lifecycle.cjs')
const driver = require('./driver.cjs')

const LOGIN_HOSTS = ['login.live.com', 'login.microsoftonline.com']
const SIGN_IN_BUTTON = 'a,button,[role="button"]'

function isLoginPage(url) {
    try {
        return LOGIN_HOSTS.includes(new URL(url).hostname)
    } catch {
        return false
    }
}

// Minimal .env reader for the one account slot matching the selected session email.
// Unlike collector.cjs (which never touches .env), this module needs the stored
// password as the second-chance fallback when cookie restore fails.
function credentialFor(email, root) {
    let text = ''
    try {
        text = fs.readFileSync(path.join(root, '.env'), 'utf8')
    } catch {
        return null
    }
    const values = new Map()
    for (const line of text.split(/\r?\n/)) {
        const match = /^\s*(ACCOUNT_\d+_[A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line)
        if (match) values.set(match[1], match[2].replace(/^["']|["']$/g, ''))
    }
    for (const [key, value] of values) {
        if (!key.endsWith('_EMAIL') || !value || value.toLowerCase() !== String(email).toLowerCase()) continue
        const slot = key.slice(0, -'_EMAIL'.length)
        const password = values.get(slot + '_PASSWORD')
        if (!password) return null
        return { email, password, totp: values.get(slot + '_TOTP_SECRET') || null }
    }
    return null
}

function totpCode(secret) {
    const { TOTP } = require('otpauth')
    return new TOTP({ secret }).generate()
}

// Cookie restore into the app's WebView2 profile. Cookies come from the saved desktop
// storage state (loadSessions already prefers the desktop row). Nothing is manufactured:
// only previously stored session cookies are handed back to the app's own browser.
async function restoreSession(page, session) {
    await page.context().addCookies(session.cookies.map(cookie => ({ ...cookie })))
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {})
}

async function clickSubmit(page) {
    const submit = page.locator('button[type="submit"],input[type="submit"],#idSIButton9,[data-testid="primaryButton"]').first()
    await submit.click({ timeout: 8000 }).catch(async () => {
        await page.keyboard.press('Enter').catch(() => {})
    })
}

async function visible(page, selector) {
    return page.locator(selector).first().isVisible().catch(() => false)
}

// Returns true when a known state was handled; false when nothing recognized is on screen.
async function handleKnownState(page, credential, wait) {
    // Password before email: Microsoft keeps the email field rendered on later steps,
    // so checking email first would refill and loop forever.
    if (await visible(page, 'input[type="password"],input[name="passwd"]')) {
        const rejected = await page
            .locator('#passwordError,#usernameError,[data-testid="passwordError"],.alert-error')
            .first()
            .isVisible()
            .catch(() => false)
        if (rejected) throw Error('AUTO_LOGIN_REJECTED')
        await page.locator('input[type="password"],input[name="passwd"]').first().fill(credential.password)
        await clickSubmit(page)
        await wait(1500)
        return true
    }
    if (await visible(page, 'input[name="otc"]')) {
        if (!credential.totp) throw Error('AUTO_LOGIN_UNSUPPORTED_STATE')
        await page.locator('input[name="otc"]').first().fill(totpCode(credential.totp))
        await clickSubmit(page)
        await wait(1500)
        return true
    }
    if (await visible(page, 'input[type="email"],input[name="loginfmt"],input#usernameEntry')) {
        const email = page.locator('input[type="email"],input[name="loginfmt"],input#usernameEntry').first()
        if ((await email.inputValue().catch(() => '')) !== credential.email) await email.fill(credential.email)
        await clickSubmit(page)
        await wait(1500)
        return true
    }
    // "保持登录状态?" (KMSI) and similar single-primary-button confirmations.
    if (await visible(page, '[data-testid="primaryButton"],#idSIButton9')) {
        await page.locator('[data-testid="primaryButton"],#idSIButton9').first().click({ timeout: 8000 }).catch(() => {})
        await wait(1500)
        return true
    }
    return false
}

async function signIn(page, credential, options = {}) {
    const log = options.log || (() => {})
    const wait = options.pause || (ms => pause(ms))
    const formWaitMs = options.formWaitMs ?? 20000
    const flowDeadlineMs = options.flowDeadlineMs ?? 180000
    const signInButton = page.locator(SIGN_IN_BUTTON).filter({ hasText: /^\s*登录\s*$/ }).first()
    if (!(await signInButton.isVisible().catch(() => false))) throw Error('ACCOUNT_PROFILE_NOT_READY')
    log('点击应用内的“登录”，等待登录表单在本应用窗口内出现…')
    await signInButton.click({ timeout: 8000 })
    // The login form must appear inside this WebView. If nothing appears, the app
    // handed the flow to an external browser, which cannot be automated here.
    let formSeen = false
    for (let i = 0; i < Math.max(2, Math.ceil(formWaitMs / 500)); i++) {
        if (isLoginPage(page.url()) || (await visible(page, 'input[type="email"],input[name="loginfmt"],input[type="password"]'))) {
            formSeen = true
            break
        }
        await wait(500)
    }
    if (!formSeen) throw Error('AUTO_LOGIN_EXTERNAL')
    log('已进入登录流程；自动填写保存的账号信息（最多 3 分钟）。')
    const deadline = Date.now() + flowDeadlineMs
    let trustedSince = 0
    while (Date.now() < deadline) {
        if (driver.trustedPage(page.url())) {
            // Require the trusted page to hold across two polls: redirect chains
            // pass through rewards hosts on the way to login.live.com.
            trustedSince = trustedSince || Date.now()
            if (Date.now() - trustedSince >= 2500) break
        } else {
            trustedSince = 0
        }
        if (await handleKnownState(page, credential, wait)) {
            trustedSince = 0
            continue
        }
        await wait(1000)
    }
    if (!driver.trustedPage(page.url())) throw Error('AUTO_LOGIN_UNSUPPORTED_STATE')
}

// Verify, and when the app is signed out recover the sign-in automatically.
// Only mode 'run' may reach here; probe/check stay read-only and surface APP_SIGNED_OUT.
async function ensureSignedIn(page, session, options = {}) {
    const log = options.log || (() => {})
    try {
        await driver.verifyAccount(page, session.email)
        return { method: 'already-signed-in' }
    } catch (error) {
        if (error.message !== 'APP_SIGNED_OUT') throw error
    }
    log('官方应用未登录；先尝试用脚本保存的桌面会话恢复应用登录…')
    await restoreSession(page, session)
    try {
        await driver.verifyAccount(page, session.email)
        log('已用保存的桌面会话恢复应用登录。')
        return { method: 'saved-session' }
    } catch (error) {
        if (!['APP_SIGNED_OUT', 'ACCOUNT_PROFILE_NOT_READY'].includes(error.message)) throw error
    }
    const credential = credentialFor(session.email, options.root || process.cwd())
    if (!credential) {
        log('.env 中没有与该账户匹配的可用密码，无法自动兜底。')
        throw Error('NO_SAVED_CREDENTIALS')
    }
    log('会话恢复未生效；改用保存的账号密码在应用内自动登录（不打印凭据）。')
    await signIn(page, credential, options)
    await driver.verifyAccount(page, session.email)
    log('已在官方应用内完成自动登录。')
    return { method: 'credentials' }
}

module.exports = { credentialFor, restoreSession, signIn, ensureSignedIn, isLoginPage }
