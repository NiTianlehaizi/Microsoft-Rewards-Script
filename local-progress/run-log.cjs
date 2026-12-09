'use strict'
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const { pathToFileURL } = require('node:url')
function redact(text) {
    return String(text).replace(/\x1b\]8;[^\x07]*\x07/g, '').replace(/\x1b\[[0-9;]*m/g, '')
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, value => value.slice(0, 2) + '***@' + value.split('@')[1])
        .replace(/\[\d{6,}\]/g, '[account]')
        .replace(/https?:\/\/[^\s"'<>]+/gi, value => { try { const u = new URL(value); return u.origin + u.pathname } catch { return '[URL]' } })
        .replace(/((?:authorization|cookie|set-cookie|password|access[_-]?token|refresh[_-]?token|secret|otp|totp)\s*["']?\s*[:=]\s*).*/gi, '$1[REDACTED]')
        .replace(/Bearer\s+[^\s,"']+/gi, 'Bearer [REDACTED]')
}
function createLog(directory = path.join(__dirname, 'run-logs')) {
    fs.mkdirSync(directory, { recursive: true })
    const file = path.join(directory, `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.log`)
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
    const files = fs.readdirSync(directory).filter(n => /^run-\d{4}-\d\d-\d\dT[\dTZ-]+-[a-f0-9]{6}\.log$/.test(n)).sort()
    for (const name of files.slice(0, Math.max(0, files.length - 10))) {
        const target = path.resolve(directory, name)
        if (path.dirname(target) !== path.resolve(directory)) throw Error('LOG_PATH_INVALID')
        fs.unlinkSync(target)
    }
    return { file, write: text => fs.appendFileSync(file, `[${new Date().toISOString()}] ${redact(text)}\n`) }
}
function link(target, label = target, enabled = process.stdout.isTTY === true) {
    return enabled ? `\x1b]8;;${pathToFileURL(target).href}\x07${label}\x1b]8;;\x07` : label
}
function announce(journal) {
    console.log(`日志已保存：${link(journal.file)}`)
    console.log(`打开日志目录：${link(path.dirname(journal.file))}`)
    if (process.platform === 'win32' && process.stdout.isTTY) {
        const result = require('node:child_process').spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'restore-console.ps1')], {stdio:'inherit', windowsHide:true, timeout:10000})
        journal.write(`CONSOLE_RESTORE exit=${result.status} error=${result.error?.code || 'none'}`)
    }
}
module.exports = { redact, createLog, link, announce }
