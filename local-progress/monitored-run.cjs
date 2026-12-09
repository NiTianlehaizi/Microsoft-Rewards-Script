'use strict'
const { spawn, execFile } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const { colorEnvironment } = require('./terminal.cjs')
const { allowAppWindows, shouldStop } = require('./desktop-policy.cjs')
function lineReader(stream, callback) {
    let pending = ''
    stream.setEncoding('utf8')
    stream.on('data', chunk => {
        pending += chunk
        let end
        while ((end = pending.indexOf('\n')) >= 0) { callback(pending.slice(0, end)); pending = pending.slice(end + 1) }
    })
    stream.on('end', () => { if (pending) callback(pending) })
}
function monitoredRun(args, journal, options = {}) {
    return new Promise((resolve, reject) => {
        const guardPath = path.join(__dirname, 'background-guard.cjs').replaceAll('\\', '/')
        // External add-on stages are addressed by absolute path; everything else stays relative to this folder.
        const entry = path.isAbsolute(args[0]) ? args[0] : path.join(__dirname, args[0])
        const child = spawn(process.execPath, [entry, ...args.slice(1)], {
            cwd: path.join(__dirname, '..'), stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true,
            env: { ...colorEnvironment(), ...options.env, REWARDS_DIAGNOSTIC_LOG: journal.file, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require="${guardPath}"` }
        })
        journal.write(`STAGE_START ${args.join(' ')} pid=${child.pid}`)
        const allowApp = allowAppWindows(args)
        journal.write(`DESKTOP_POLICY officialAppWindows=${allowApp ? 'allowed' : 'blocked'}`)
        let stopped = null, monitor, upstreamFailed = false
        const stop = code => {
            if (stopped || child.exitCode !== null) return
            stopped = code
            journal.write(`STOP_OWNED_TREE reason=${code}`)
            execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
                if (error) journal.write(`CLEANUP_FAILED ${error.message}`)
            })
        }
        const cancel = () => stop(130)
        process.once('SIGINT', cancel)
        const budget = require('./stage-budget.cjs').timeoutMs(args)
        journal.write(`STAGE_TIMEOUT minutes=${budget/60000}`)
        const timer = setTimeout(() => stop(124), budget)
        for (const [name, stream, output] of [['stdout', child.stdout, process.stdout], ['stderr', child.stderr, process.stderr]]) {
            stream.on('data', chunk => output.write(chunk))
            lineReader(stream, line => {
                journal.write(`${name}: ${line}`)
                if(args[0]==='cli.cjs' && ['run','run-collect'].includes(args[1]) && /\[FLOW\].*失败|Page crashed/.test(line)) {
                    upstreamFailed=true
                    const os=require('node:os')
                    journal.write(`UPSTREAM_FAILURE_DETECTED freeMemoryMB=${Math.round(os.freemem()/1048576)} totalMemoryMB=${Math.round(os.totalmem()/1048576)}`)
                }
            })
        }
        if (child.pid && process.platform === 'win32') {
            monitor = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'desktop-monitor.ps1'), '-RootId', String(child.pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
            lineReader(monitor.stdout, line => {
                try {
                    const sample = JSON.parse(line)
                    journal.write(`DESKTOP ${JSON.stringify(sample)}`)
                    if (shouldStop(sample, allowApp)) {
                        journal.write(`DESKTOP_INTERFERENCE visibleOwned=${sample.visibleOwned} foregroundOwned=${sample.foregroundOwned}`)
                        process.stderr.write('检测到本次浏览器或应用出现桌面窗口，已停止本次运行。\n')
                        stop(125)
                    }
                } catch { journal.write('DESKTOP_SAMPLE_INVALID'); stop(125) }
            })
            lineReader(monitor.stderr, line => journal.write(`DESKTOP_ERROR ${line}`))
            monitor.on('error', error => { journal.write(`DESKTOP_MONITOR_FAILED ${error.message}`); stop(125) })
            monitor.on('exit', code => { if (code && child.exitCode === null) stop(125) })
        }
        const cleanup = () => {
            clearTimeout(timer)
            process.removeListener('SIGINT', cancel)
            if (monitor) monitor.kill()
        }
        child.once('error', error => { cleanup(); journal.write(`SPAWN_ERROR ${error.stack}`); reject(error) })
        child.once('close', (code, signal) => {
            cleanup()
            if (stopped) {
                const lock = path.join(__dirname, 'windows-rewards', 'run.lock')
                try {
                    // A forced stop cannot run the child's finally block. Remove only
                    // the known lock whose recorded owner is precisely this child.
                    if (fs.readFileSync(lock, 'utf8').trim() === String(child.pid)) fs.unlinkSync(lock)
                } catch (error) { if (error.code !== 'ENOENT') journal.write(`LOCK_CLEANUP_FAILED ${error.message}`) }
            }
            const result = stopped ?? (code===0 && upstreamFailed ? 1 : code) ?? (signal === 'SIGINT' ? 130 : 1)
            journal.write(`STAGE_END exit=${result} signal=${signal || 'none'}`)
            resolve(result)
        })
    })
}
module.exports = { monitoredRun, lineReader }
