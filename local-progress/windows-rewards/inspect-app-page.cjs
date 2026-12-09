'use strict'
// Temporary read-only diagnostic (2026-09-25): the PC module fails at ACCOUNT_CHECK with
// ACCOUNT_PROFILE_NOT_READY, meaning the app loaded a trusted page but the "查看个人资料"
// button never became visible. This script launches the app through the module's own driver
// (same hidden launch, same temporary CDP port, same ownership check) and prints what the
// page actually shows. Clicks nothing, claims nothing, closes the app afterwards.
const driver = require('./driver.cjs')
const { redact } = require('../run-log.cjs')

function sanitizeUrl(raw) {
    try {
        const u = new URL(raw)
        return `${u.protocol}//${u.hostname}${u.pathname}` + (u.search ? '?[query stripped]' : '')
    } catch {
        return '[unparseable]'
    }
}

async function main() {
    console.log('launching app via driver (hidden, temporary CDP port)...')
    const connection = await driver.launch({})
    try {
        const page = connection.page
        console.log(`app version: ${connection.version}`)
        console.log(`page url: ${sanitizeUrl(page.url())}`)
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {})
        await page.waitForTimeout(8000)
        console.log(`after settle url: ${sanitizeUrl(page.url())}`)
        const title = await page.title().catch(() => '[failed]')
        console.log(`title: ${JSON.stringify(title)}`)
        const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(e => `[evaluate failed] ${e.message}`)
        console.log(`body text chars: ${text.length}`)
        console.log('--- body text (redacted, first 1200 chars) ---')
        console.log(redact(String(text).replace(/\n{2,}/g, '\n').slice(0, 1200)))
        console.log('--- indicator words ---')
        for (const word of ['查看个人资料', '个人资料', '登录', '更新', '版本', '公告', ' Survey', '问卷', '积分赚取']) {
            const count = String(text).split(word).length - 1
            console.log(`  ${JSON.stringify(word)}: ${count}`)
        }
        const buttons = await page
            .locator('button,[role="button"],a')
            .evaluateAll(nodes =>
                nodes
                    .map(el => (el.innerText || el.textContent || '').trim())
                    .filter(t => t && t.length <= 30)
            )
            .catch(e => [`[failed] ${e.message}`])
        console.log(`--- control labels (${Array.isArray(buttons) ? buttons.length : 0}) ---`)
        console.log(redact([...new Set(buttons)].slice(0, 40).join(' | ')))
    } finally {
        await connection.cleanup()
        console.log('app closed.')
    }
}

main().catch(e => {
    console.log(`DIAG_FAILED ${e.name}: ${e.message}`)
    if (/REWARDS_APP_IN_USE/.test(e.message))
        console.log('Rewards 应用实例无法退出或 WebView2 仍被占用，诊断未启动；请手动完全退出应用（窗口和托盘图标）后重试。')
})
