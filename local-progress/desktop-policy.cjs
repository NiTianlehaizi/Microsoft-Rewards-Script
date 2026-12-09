'use strict'
function allowAppWindows(args) {
    return args[0] === 'windows-rewards/cli.cjs' && ['run', 'probe'].includes(args[1])
}
function shouldStop(sample, allowApp) {
    if (!sample.visibleOwned && !sample.foregroundOwned) return false
    if (!allowApp) return true
    const processes = new Map((sample.processes || []).map(p => [p.id, p]))
    const belongsToApp = pid => {
        const seen = new Set()
        while (processes.has(pid) && !seen.has(pid)) {
            seen.add(pid)
            const p = processes.get(pid)
            if (p.name.toLowerCase() === 'microsoft-rewards-desktop.exe') return true
            pid = p.parent
        }
        return false
    }
    const visible = (sample.windows || []).filter(w => w.visible)
    if (visible.length !== sample.visibleOwned || visible.some(w => !belongsToApp(w.pid))) return true
    return Boolean(sample.foregroundOwned && !belongsToApp(sample.foregroundOwnedPid))
}
module.exports = { allowAppWindows, shouldStop }
