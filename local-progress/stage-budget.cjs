'use strict'
const path = require('node:path')
function timeoutMs(args) {
    // Upstream includes six five-minute Edge reports plus user-configured
    // search/read waits of up to eight minutes each. This is not a hang.
    if(args[0]==='cli.cjs' && ['run','run-collect'].includes(args[1])) return 6*60*60*1000
    if(args[0]==='cli.cjs' && args[1]==='refresh') return 5*60*1000
    // External add-on stages run by absolute path need a much shorter budget than the default.
    if(path.isAbsolute(args[0]||'')) return 5*60*1000
    return 30*60*1000
}
module.exports={timeoutMs}
