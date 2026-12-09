'use strict'
function colorEnvironment(env = process.env, isTTY = process.stdout.isTTY === true) {
    const explicit = env.REWARDS_COLOR
    const force = env.FORCE_COLOR
    const enabled = explicit !== undefined ? explicit === '1'
        : force !== undefined ? force !== '0' && force !== 'false'
        : env.NO_COLOR !== undefined ? false : isTTY
    return { ...env, REWARDS_COLOR: enabled ? '1' : '0',
        FORCE_COLOR: enabled ? (['1', '2', '3'].includes(force) ? force : '1') : '0' }
}
function stopMessage(code) {
    return {
        124: '本轮已中止：任务运行超时；不自动重跑。',
        125: '本轮已中止：桌面隔离检查未通过（出现窗口、占用前台或监测失败）；不自动重跑。未完成任务见上方进度，具体原因见日志。',
        130: '本轮已取消；不自动重跑。'
    }[code]
}
function failureText(text, env = process.env, isTTY = process.stdout.isTTY === true) {
    return colorEnvironment(env, isTTY).REWARDS_COLOR === '1' ? `\x1b[91m${text}\x1b[0m` : text
}
module.exports = { colorEnvironment, stopMessage, failureText }
