'use strict'
const fs = require('node:fs')
function lockFile(location) {
    let handle
    try {
        handle = fs.openSync(location, 'wx', 0o600)
    } catch (error) {
        if (error.code !== 'EEXIST') throw error
        // Serialize stale-owner recovery; never remove a live process's lock.
        let recovery
        const recoveryPath = location + '.recovery'
        try { recovery = fs.openSync(recoveryPath, 'wx', 0o600) }
        catch { throw Error('ALREADY_RUNNING') }
        try {
            let owner
            try { owner = fs.readFileSync(location,'utf8').trim() }
            catch (e) { if(e.code!=='ENOENT')throw e }
            if (owner !== undefined) {
                if (!/^[1-9]\d*$/.test(owner)) throw Error('ALREADY_RUNNING')
                try { process.kill(Number(owner),0); throw Error('ALREADY_RUNNING') }
                catch (e) { if(e.code!=='ESRCH')throw Error('ALREADY_RUNNING') }
                fs.unlinkSync(location)
            }
            try { handle=fs.openSync(location,'wx',0o600) }
            catch (e) { if(e.code==='EEXIST')throw Error('ALREADY_RUNNING');throw e }
        } finally {
            fs.closeSync(recovery)
            fs.unlinkSync(recoveryPath)
        }
    }
    try {
        fs.writeSync(handle, String(process.pid))
    } catch (e) {
        fs.closeSync(handle)
        fs.unlinkSync(location)
        throw e
    }
    let released = false
    return () => {
        if (!released) {
            released = true
            fs.closeSync(handle)
            fs.unlinkSync(location)
        }
    }
}
function guard(signal) {
    if (signal?.aborted) throw Error('CANCELLED')
}
function pause(ms, signal) {
    guard(signal)
    return new Promise((resolve, reject) => {
        const cancel = () => {
            clearTimeout(timer)
            reject(Error('CANCELLED'))
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', cancel)
            resolve()
        }, ms)
        signal?.addEventListener('abort', cancel, { once: true })
    })
}
module.exports = { lockFile, guard, pause }
