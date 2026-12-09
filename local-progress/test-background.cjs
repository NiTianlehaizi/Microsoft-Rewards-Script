'use strict'
const fs = require('node:fs')
const { createLog } = require('./run-log.cjs')
async function main() {
    const journal = createLog()
    journal.write('BACKGROUND_TEST_START: no Rewards tasks or sign-in')
    const code = await require('./monitored-run.cjs').monitoredRun(['background-fixture.cjs'], journal)
    const samples = fs.readFileSync(journal.file, 'utf8').split('\n').filter(line => line.includes('DESKTOP {')).map(line => JSON.parse(line.slice(line.indexOf('{'))))
    const observed = samples.filter(s => s.guiProcesses > 0)
    const passed = code === 0 && observed.length > 0 && observed.every(s => !s.foregroundOwned && s.visibleOwned === 0)
    console.log(passed ? '通过：已观察到测试浏览器运行，无本次进程的可见桌面窗口或前台占用。' : '未通过：桌面隔离检查异常或未取得有效样本。')
    console.log(`鼠标可见状态：${observed.some(s => s.cursorKnown && !s.cursorShowing) ? '观察到隐藏（无法仅据此归因于脚本）' : observed.some(s => s.cursorKnown) ? '采样时可见' : '未取得'}。`)
    journal.write(`BACKGROUND_TEST_END passed=${passed} samples=${observed.length}`)
    require('./run-log.cjs').announce(journal)
    process.exitCode = passed ? 0 : 1
}
main().catch(() => { console.error('后台隔离测试失败。'); process.exitCode = 1 })
