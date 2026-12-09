'use strict'
const fs = require('node:fs'), path = require('node:path')
const { day } = require('./model.cjs')
const { lockFile } = require('./windows-rewards/lifecycle.cjs')
const stateFile = path.join(__dirname, 'scheduled-state.json')
function eligibility(now, previous) {
    if (now.getHours() < 16) return 'BEFORE_16'
    if (previous?.date === day(now)) return 'ALREADY_STARTED_TODAY'
    return 'RUN'
}
function previous(file = stateFile) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return null; throw Error('SCHEDULE_STATE_INVALID') }
}
function save(value, file = stateFile) {
    const temp = file + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode:0o600 })
    fs.renameSync(temp, file)
}
async function main({ checkOnly = false, now = new Date(), directory = __dirname, journal,
    runComplete, marker = process.env.REWARDS_RUN_MARKER } = {}) {
    const file = path.join(directory, 'scheduled-state.json')
    if (checkOnly) { console.log(JSON.stringify({ decision:eligibility(now,previous(file)), localTime:now.toLocaleString('zh-CN') })); return 0 }
    journal ||= require('./run-log.cjs').createLog(path.join(directory, 'run-logs'))
    let release, releaseRunner
    try {
        release = lockFile(path.join(directory,'scheduled.lock'))
        const decision = eligibility(now, previous(file))
        journal.write(`SCHEDULE_GATE decision=${decision} localTime=${now.toLocaleString('zh-CN')} trigger=windows-scheduled-task`)
        if (decision !== 'RUN') return 0
        // Acquire the actual runner lock, recovering only a confirmed exited owner.
        // Pass ownership through launch so no check/release/reacquire race can duplicate a run.
        try { releaseRunner = lockFile(path.join(directory, 'complete.lock')) }
        catch (error) {
            if (error.message !== 'ALREADY_RUNNING') throw error
            journal.write('SCHEDULE_SKIP full runner lock is held; no daily claim written')
            return 0
        }
        const record = { date:day(now), startedAt:now.toISOString(), status:'started', log:journal.file }
        // Claim before launch: later logons must not duplicate this day's automatic run.
        save(record, file)
        if (marker) fs.writeFileSync(marker, 'started', {flag:'wx'})
        const code = await (runComplete || require('./run-complete.cjs').main)([], {journal, release:releaseRunner})
        save({...record,status:'finished',finishedAt:new Date().toISOString(),exitCode:code}, file)
        journal.write(`SCHEDULE_END exit=${code}`)
        return code
    } catch (error) { journal.write(`SCHEDULE_FAILED ${error.stack}`); throw error }
    finally { if(releaseRunner)releaseRunner(); if(release)release() }
}
if(require.main===module)main({checkOnly:process.argv.includes('--check')}).then(code=>{process.exitCode=code}).catch(()=>{console.error('自动运行未启动或已失败，请查看运行日志。');process.exitCode=1})
module.exports={eligibility,main}
