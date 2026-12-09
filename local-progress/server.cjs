'use strict'
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { readProgress, day, validDate } = require('./model.cjs')
const { refresh } = require('./collector.cjs')
function createServer({ read = readProgress, update = refresh } = {}) {
    let running = null,
        refreshedAt = 0
    return http.createServer(async (req, res) => {
        const host = req.headers.host,
            port = res.socket.localPort
        const permitted = [`127.0.0.1:${port}`, `localhost:${port}`]
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader(
            'Content-Security-Policy',
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
        )
        const send = (status, obj) => {
            res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(obj))
        }
        if (!permitted.includes(host)) return send(403, { error: '仅允许本机访问' })
        if (req.headers.origin && req.headers.origin !== `http://${host}`) return send(403, { error: '不允许跨站访问' })
        try {
            const url = new URL(req.url, `http://${host}`)
            if (req.method === 'GET' && url.pathname === '/api/progress') {
                const date = url.searchParams.get('date') || day()
                if (!validDate(date)) return send(400, { error: '日期无效' })
                return send(200, read(date))
            }
            if (req.method === 'POST' && url.pathname === '/api/refresh') {
                if (req.headers['x-progress-request'] !== '1') return send(403, { error: '请求来源无效' })
                if (!running && Date.now() - refreshedAt < 30000)
                    return send(429, { error: '请等 30 秒后再查询微软数据' })
                if (!running) {
                    refreshedAt = Date.now()
                    running = Promise.resolve()
                        .then(update)
                        .finally(() => {
                            running = null
                        })
                }
                return send(200, { results: await running })
            }
            const files = {
                '/': ['index.html', 'text/html'],
                '/app.js': ['app.js', 'text/javascript'],
                '/style.css': ['style.css', 'text/css']
            }
            if (req.method === 'GET' && files[url.pathname]) {
                const [file, type] = files[url.pathname]
                res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` })
                res.end(fs.readFileSync(path.join(__dirname, file)))
                return
            }
            return send(req.method === 'GET' ? 404 : 405, { error: '没有此只读功能' })
        } catch {
            return send(500, { error: '数据暂不可用，请稍后重试' })
        }
    })
}
if (require.main === module) {
    const port = Number(process.env.REWARDS_PROGRESS_PORT || 3218)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        console.error('端口应为 1024–65535 的整数')
        process.exitCode = 1
    } else {
        const s = createServer()
        s.on('error', e => {
            console.error(
                e.code === 'EADDRINUSE'
                    ? '端口被占用；请检查是否已开启进度页面，或设置 REWARDS_PROGRESS_PORT。'
                    : '本地服务启动失败'
            )
            process.exitCode = 1
        })
        s.listen(port, '127.0.0.1', () => console.log(`当日进度：http://127.0.0.1:${port}（Ctrl+C 关闭）`))
    }
}
module.exports = { createServer }
