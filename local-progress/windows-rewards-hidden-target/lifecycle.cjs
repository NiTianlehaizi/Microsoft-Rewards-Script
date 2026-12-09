'use strict'
const fs = require('node:fs')
function lockFile(location) {
    let handle
    try {
        handle = fs.openSync(location, 'wx', 0o600)
    } catch {
        throw Error('ALREADY_RUNNING')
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
