'use strict'
const entries = {
    query: ['cli.cjs', 'refresh'], upstream: ['cli.cjs', 'run'],
    pc: ['windows-rewards/cli.cjs', 'run'], hidden: ['windows-rewards-hidden-target/cli.cjs', 'run'],
    'pc-check': ['windows-rewards/cli.cjs', 'check'], 'hidden-check': ['windows-rewards-hidden-target/cli.cjs', 'check'],
    'pc-probe': ['windows-rewards/cli.cjs', 'probe'], 'hidden-probe': ['windows-rewards-hidden-target/cli.cjs', 'probe'],
    target: ['windows-rewards-hidden-target/test-target.cjs']
}
async function main(argv = process.argv.slice(2), options = {}) {
    const [name, ...args] = argv
    if (!entries[name]) throw Error('UNKNOWN_ENTRY')
    const journal = options.journal || require('./run-log.cjs').createLog()
    const monitor = options.monitoredRun || require('./monitored-run.cjs').monitoredRun
    let code = 1, failure
    try {
        journal.write(`SINGLE_START ${name}`)
        code = await monitor([...entries[name], ...args], journal)
        const { stopMessage, failureText } = require('./terminal.cjs')
        const message = stopMessage(code)
        if (message) { console.error(failureText(message)); journal.write(message) }
    } catch (error) { journal.write(`SINGLE_FAILED ${error.stack}`); failure=error }
    finally {
        if(!['query','upstream'].includes(name)) {
            try {
                const refreshCode = await monitor(['cli.cjs','refresh'], journal, {env:{REWARDS_SUMMARY_OWNER:'runner'}})
                if(!code && refreshCode)code=refreshCode
            } catch(error) { if(!code)code=1; journal.write('SINGLE_REFRESH_FAILED '+error.message) }
            try {
                const m=require('./model.cjs'), date=m.day()
                const text='\n本次单项执行后的完整汇报\n'+m.summary((options.readProgress || m.readProgress)(), {extraStreaks:require('./cli.cjs').extraStreaks(date),color:process.stdout.isTTY===true})
                console.log(text);journal.write(text)
            } catch(error) { if(!code)code=1;journal.write('SINGLE_REPORT_FAILED '+error.message);console.error('完整汇报读取失败，请用 summary 查看已有记录。') }
        }
        journal.write('SINGLE_END'); require('./run-log.cjs').announce(journal)
    }
    if(failure)throw failure
    return code
}
if(require.main===module)main().then(code => { process.exitCode = code }).catch(() => { console.error('运行失败，已停止。'); process.exitCode = 1 })
module.exports={main}
