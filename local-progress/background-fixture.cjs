'use strict'
const { chromium } = require('patchright')
async function main() {
    const browser = await chromium.launch({ headless: true })
    try {
        const page = await browser.newPage()
        await page.setContent('<button style="margin:100px;width:300px;height:100px" onclick="this.dataset.clicks=String(Number(this.dataset.clicks||0)+1)">test</button><div style="height:3000px">test</div>')
        const { createCursor } = require('ghost-cursor-playwright-port')
        await createCursor(page).click('button')
        await page.locator('button').click()
        await page.mouse.wheel(0, 600)
        await page.waitForTimeout(8000)
        if (Number(await page.locator('button').getAttribute('data-clicks')) < 1) throw Error('FIXTURE_CLICK_FAILED')
        console.log('隔离浏览器点击和滚动测试完成。')
    } finally { await browser.close() }
}
main().catch(error => { require('./diagnostics.cjs').write(error.stack); console.error('后台隔离测试失败。'); process.exitCode = 1 })
