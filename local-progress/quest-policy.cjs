'use strict'
const CLICK_TARGETS = new Set([
    'https://www.bing.com/search',
    'https://www.bing.com/apps/wallpaper/themes/halloween',
    'https://www.bing.com/tools/ai/halloween'
])
function supportedTarget(href) {
    try { const u = new URL(href); return !u.username && !u.password && CLICK_TARGETS.has(u.origin + u.pathname) }
    catch { return false }
}
function crossDayInstructions(text) {
    text = String(text || '').replace(/\s+/g, ' ')
    const counter = text.match(/(\d+)\s*\/\s*(\d+)\s*(?:天已完成|天完成|days?\s*complete)/i)
    const crossDay = /搜索.{0,80}\d+\s*天中的\s*\d+\s*天|不同(?:日期|天)|(?:搜索|search).{0,100}(?:间隔|相隔|等待|apart)|\d+\s+out of\s+\d+\s+days|different days|days?\s*complete|天(?:已)?完成/i.test(text)
    if (!crossDay) return null
    const hours = text.match(/(?:间隔|相隔|等待).{0,12}?(\d+)\s*小时|(?:at least\s+)?(\d+)\s*hours?\s*(?:apart|or (?:more|longer))/i)
    const intervalHours = hours ? Number(hours[1] || hours[2]) : null
    const dayProgress = counter ? { current: Number(counter[1]), max: Number(counter[2]) } : null
    if (dayProgress && (dayProgress.max < 1 || dayProgress.current > dayProgress.max)) throw Error('UNKNOWN_TASK_STATE')
    const reason = `进行中${dayProgress ? `：${dayProgress.current}/${dayProgress.max} 天` : '：需跨日完成'}${intervalHours ? `，需间隔至少 ${intervalHours} 小时` : '，需跨日按不同日期完成'}`
    const platform=/移动设备|移动端|mobile/i.test(text)?'mobile':/桌面端|桌面上|desktop/i.test(text)?'desktop':null
    return { deferred: true, dayProgress, intervalHours, platform, manualReason: reason }
}
module.exports = { supportedTarget, crossDayInstructions }
