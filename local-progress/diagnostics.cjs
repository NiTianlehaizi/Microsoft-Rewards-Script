'use strict'
const fs = require('node:fs'), path = require('node:path')
const { redact } = require('./run-log.cjs')
function write(text) {
    const file = process.env.REWARDS_DIAGNOSTIC_LOG
    if (!file || path.dirname(path.resolve(file)) !== path.join(__dirname, 'run-logs')) return
    try { fs.appendFileSync(file, `[${new Date().toISOString()}] ${redact(text)}\n`) } catch {}
}
const wrapped = Symbol('diagnostic-http')
function errorDetail(error) {
    const cause = error?.cause
    return JSON.stringify({name:error?.name,code:error?.code,status:error?.response?.status,stack:error?.stack || String(error),cause:cause ? {name:cause.name,code:cause.code,stack:cause.stack || String(cause)} : undefined})
}
function instrumentHttp(http) {
    if (!http?.request || http[wrapped]) return
    const request = http.request
    http.request = async function (options, ...rest) {
        let target = '[unknown]'
        try { const url = new URL(options?.url); target = url.origin + url.pathname } catch {}
        const start = Date.now()
        try {
            const result = await request.call(this, options, ...rest)
            write(`HTTP_OK method=${options?.method || 'GET'} url=${target} status=${result?.status} ms=${Date.now()-start} dashboard=${!!result?.data?.dashboard} flyout=${!!result?.data?.flyoutResult}`)
            return result
        } catch (error) {
            write(`HTTP_FAILED method=${options?.method || 'GET'} url=${target} ms=${Date.now()-start} ${errorDetail(error)}`)
            throw error
        }
    }
    http[wrapped] = true
}
function instrumentLogger(logger) {
    if (!logger || logger[wrapped]) return
    for (const level of ['debug','info','warn','error']) {
        const original = logger[level]
        if (typeof original !== 'function') continue
        logger[level] = function (platform, title, message, ...rest) {
            write(`APP_${level.toUpperCase()} platform=${platform} title=${title} ${message instanceof Error ? message.stack : String(message)}`)
            return original.call(this, platform, title, message, ...rest)
        }
    }
    logger[wrapped] = true
}
module.exports = { write, instrumentHttp, instrumentLogger }
