'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { spawnSync } = require('node:child_process')
const { main } = require('./scheduled-run.cjs')
const { lockFile } = require('./windows-rewards/lifecycle.cjs')

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-schedule-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    const lines = [], file = path.join(directory, 'scheduled-state.json')
    return { directory, file, lines, now: new Date('2026-10-16T16:00:03'),
        marker: path.join(directory, 'started.marker'),
        journal: { file: path.join(directory, 'fixture.log'), write: text => lines.push(text) } }
}

test('16:00 recovers an exited validation lock and holds it continuously through the full run', async t => {
    const f = fixture(t), lock = path.join(f.directory, 'complete.lock')
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    assert.throws(() => process.kill(dead, 0), error => error.code === 'ESRCH')
    fs.writeFileSync(lock, String(dead))
    let runs = 0
    const code = await main({ ...f, runComplete: async (args, options) => {
        runs++
        assert.deepEqual(args, [])
        assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
        assert.throws(() => lockFile(lock), /ALREADY_RUNNING/)
        assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).status, 'started')
        options.release() // The real complete runner releases in its finally block.
        return 0
    } })
    assert.equal(code, 0)
    assert.equal(runs, 1)
    assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).status, 'finished')
    assert.equal(fs.readFileSync(f.marker, 'utf8'), 'started')
    assert.equal(fs.existsSync(lock), false)
    assert.equal(fs.existsSync(path.join(f.directory, 'scheduled.lock')), false)
})

test('a running script keeps its lock and a skipped schedule does not claim today', async t => {
    const f = fixture(t), lock = path.join(f.directory, 'complete.lock')
    fs.writeFileSync(lock, String(process.pid))
    let runs = 0
    assert.equal(await main({ ...f, runComplete: async () => { runs++; return 0 } }), 0)
    assert.equal(runs, 0)
    assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
    assert.equal(fs.existsSync(f.file), false)
    assert.equal(fs.existsSync(f.marker), false)
    assert.ok(f.lines.some(line => line.includes('SCHEDULE_SKIP') && line.includes('no daily claim')))
})

test('a nonzero full run retains its failure in the schedule record and releases both locks', async t => {
    const f = fixture(t)
    assert.equal(await main({ ...f, runComplete: async () => 1 }), 1)
    const state = JSON.parse(fs.readFileSync(f.file, 'utf8'))
    assert.equal(state.exitCode, 1)
    assert.equal(state.status, 'finished')
    assert.equal(fs.existsSync(path.join(f.directory, 'complete.lock')), false)
    assert.equal(fs.existsSync(path.join(f.directory, 'scheduled.lock')), false)
})

test('a launch exception releases the reservation without allowing a second automatic launch today', async t => {
    const f = fixture(t)
    await assert.rejects(main({ ...f, runComplete: async () => { throw Error('FIXTURE_LAUNCH_FAILURE') } }), /FIXTURE_LAUNCH_FAILURE/)
    assert.equal(fs.existsSync(path.join(f.directory, 'complete.lock')), false)
    assert.equal(fs.existsSync(path.join(f.directory, 'scheduled.lock')), false)
    assert.equal(await main({ ...f, runComplete: async () => { throw Error('SHOULD_NOT_RUN') } }), 0)
    assert.ok(f.lines.some(line => line.includes('ALREADY_STARTED_TODAY')))
})

test('concurrent automatic launchers cannot start two complete runners', async t => {
    const f = fixture(t)
    let finish, runs = 0
    const first = main({ ...f, runComplete: async () => { runs++; return new Promise(resolve => { finish = resolve }) } })
    try {
        await assert.rejects(main({ ...f, runComplete: async () => { runs++; return 0 } }), /ALREADY_RUNNING/)
        assert.equal(runs, 1)
    } finally { finish(0); await first }
})

test('before 16:00 remains a skip without reclaiming or rewriting a previous lock', async t => {
    const f = fixture(t), lock = path.join(f.directory, 'complete.lock')
    fs.writeFileSync(lock, '123456789')
    assert.equal(await main({ ...f, now: new Date('2026-10-16T15:59:59'),
        runComplete: async () => { throw Error('SHOULD_NOT_RUN') } }), 0)
    assert.equal(fs.readFileSync(lock, 'utf8'), '123456789')
    assert.equal(fs.existsSync(f.file), false)
})
