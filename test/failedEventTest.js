const assert = require('assert')
const delay = require('delay')
const helper = require('./testHelper')

describe('failed event', function () {
  const defaults = {
    noSupervisor: true,
    noScheduling: true
  }

  const waitFor = async (predicate, timeout = 5000) => {
    const deadline = Date.now() + timeout

    while (!(await predicate())) {
      assert(Date.now() < deadline, 'condition not met in time')
      await delay(20)
    }
  }

  const collectFailed = (boss) => {
    const events = []
    boss.on('failed', event => events.push(event))
    return events
  }

  const runSql = async (text, values) => {
    const db = await helper.getDb()

    try {
      return await db.executeSql(text, values)
    } finally {
      await db.close()
    }
  }

  it('should emit each failed attempt of a handler that throws, telling a retry from the terminal failure', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    const jobId = await boss.send(queue, { some: 'data' }, { retryLimit: 1, retryDelay: 0 })

    let attempts = 0
    const thrown = []

    await boss.work(queue, { newJobCheckInterval: 100 }, async () => {
      attempts++
      const error = new Error(`attempt ${attempts}`)
      thrown.push(error)
      throw error
    })

    await waitFor(() => failed.length === 2)
    await delay(300)

    assert.strictEqual(failed.length, 2)

    const [first, last] = failed

    assert.strictEqual(first.id, jobId)
    assert.strictEqual(first.name, queue)
    assert.deepStrictEqual(first.data, { some: 'data' })
    assert.strictEqual(first.reason, 'error')
    assert.strictEqual(first.state, 'retry')
    assert.strictEqual(first.willRetry, true)
    assert.strictEqual(first.retryCount, 0)
    assert.strictEqual(first.retryLimit, 1)
    assert(first.startedOn instanceof Date)
    assert(first.retryAfter instanceof Date)
    assert.strictEqual(first.error, thrown[0])

    assert.strictEqual(last.id, jobId)
    assert.strictEqual(last.reason, 'error')
    assert.strictEqual(last.state, 'failed')
    assert.strictEqual(last.willRetry, false)
    assert.strictEqual(last.retryCount, 1)
    assert.strictEqual(last.retryAfter, null)
    assert.strictEqual(last.error, thrown[1])

    assert(last.startedOn > first.startedOn)
  })

  it('should emit a timed out attempt once, even when its handler throws later', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    const jobId = await boss.send(queue, null, { expireInSeconds: 1 })

    let threw = false

    await boss.work(queue, { newJobCheckInterval: 100 }, async () => {
      await delay(1500)
      threw = true
      throw new Error('late')
    })

    await waitFor(() => threw)
    await delay(300)

    assert.strictEqual(failed.length, 1)

    const [event] = failed

    assert.strictEqual(event.id, jobId)
    assert.strictEqual(event.reason, 'timeout')
    assert.strictEqual(event.state, 'failed')
    assert.strictEqual(event.willRetry, false)
    assert.strictEqual(event.error.message, 'handler execution exceeded 1000ms')

    const job = await helper.getJobById(this.test.bossConfig.schema, jobId)

    assert.strictEqual(job.state, 'failed')
    assert.strictEqual(job.output.message, 'handler execution exceeded 1000ms')
  })

  it('should emit an event per job of a batch whose handler throws', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    const jobIds = await Promise.all([boss.send(queue), boss.send(queue), boss.send(queue)])

    const error = new Error('batch failed')

    await boss.work(queue, { batchSize: 3, newJobCheckInterval: 100 }, async () => {
      throw error
    })

    await waitFor(() => failed.length === 3)

    assert.deepStrictEqual(failed.map(event => event.id).sort(), jobIds.sort())
    assert(failed.every(event => event.reason === 'error' && event.error === error && !event.willRetry))
  })

  it('should emit the jobs failed by stop() with failActive', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    const jobId = await boss.send(queue, null, { retryLimit: 1, retryDelay: 60 })

    let started = false
    let release

    await boss.work(queue, { newJobCheckInterval: 100 }, () => {
      started = true
      return new Promise((resolve, reject) => { release = () => reject(new Error('late')) })
    })

    await waitFor(() => started)

    await boss.stop({ graceful: false, failActive: true })

    release()
    await delay(300)

    assert.strictEqual(failed.length, 1)

    const [event] = failed

    assert.strictEqual(event.id, jobId)
    assert.strictEqual(event.reason, 'stopped')
    assert.strictEqual(event.state, 'retry')
    assert.strictEqual(event.willRetry, true)
    assert.strictEqual(event.error.message, 'pg-boss stopped before the job finished')
  })

  it('should emit the jobs maintenance expires, with and without retries left', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    const terminalId = await boss.send(queue, null, { expireInSeconds: 1 })
    const retryId = await boss.send(queue, null, { expireInSeconds: 1, retryLimit: 1, retryDelay: 60 })

    await boss.fetch(queue, 2)
    await delay(1100)

    await boss.expire()

    assert.strictEqual(failed.length, 2)

    const terminal = failed.find(event => event.id === terminalId)
    const retry = failed.find(event => event.id === retryId)

    assert.strictEqual(terminal.reason, 'expired')
    assert.strictEqual(terminal.state, 'expired')
    assert.strictEqual(terminal.willRetry, false)
    assert.strictEqual(terminal.retryAfter, null)
    assert.strictEqual(terminal.error, null)

    assert.strictEqual(retry.reason, 'expired')
    assert.strictEqual(retry.state, 'retry')
    assert.strictEqual(retry.willRetry, true)
    assert(retry.retryAfter > new Date())

    await boss.expire()

    assert.strictEqual(failed.length, 2)
  })

  it('should emit expired jobs from scheduled maintenance', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noScheduling: true, maintenanceIntervalSeconds: 1 })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    const jobId = await boss.send(queue, null, { expireInSeconds: 1 })

    await boss.fetch(queue)

    await waitFor(() => failed.length === 1, 8000)

    assert.strictEqual(failed[0].id, jobId)
    assert.strictEqual(failed[0].reason, 'expired')
  })

  it('should not emit again when a handler throws after maintenance expired its attempt', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const schema = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    const jobId = await boss.send(queue, null, { expireInSeconds: 60 })

    let started = false
    let release

    await boss.work(queue, { newJobCheckInterval: 100 }, () => {
      started = true
      return new Promise((resolve, reject) => { release = () => reject(new Error('late')) })
    })

    await waitFor(() => started)

    // The worker's own timer still has a minute to run
    await runSql(`UPDATE ${schema}.job SET expireIn = interval '1 millisecond' WHERE id = $1`, [jobId])

    await boss.expire()

    assert.strictEqual(failed.length, 1)
    assert.strictEqual(failed[0].reason, 'expired')

    release()
    await delay(300)

    assert.strictEqual(failed.length, 1)
    assert.strictEqual((await helper.getJobById(schema, jobId)).state, 'expired')
  })

  it('should report a singleton queue job whose retry would collide as terminal', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)
    const options = { singletonKey: 'key', useSingletonQueue: true, retryLimit: 1, retryDelay: 60 }

    const activeId = await boss.send(queue, null, options)

    let started = false
    let release

    await boss.work(queue, { newJobCheckInterval: 100 }, () => {
      started = true
      return new Promise((resolve, reject) => { release = () => reject(new Error('failed')) })
    })

    await waitFor(() => started)

    assert(await boss.send(queue, null, options))

    release()

    await waitFor(() => failed.length === 1)

    const [event] = failed

    assert.strictEqual(event.id, activeId)
    assert.strictEqual(event.state, 'failed')
    assert.strictEqual(event.willRetry, false)
    assert(event.retryCount < event.retryLimit)
  })

  it('should report an expired singleton queue job whose retry would collide as terminal', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)
    const options = { singletonKey: 'key', useSingletonQueue: true, retryLimit: 1, retryDelay: 60, expireInSeconds: 1 }

    const activeId = await boss.send(queue, null, options)

    await boss.fetch(queue)

    assert(await boss.send(queue, null, options))

    await delay(1100)
    await boss.expire()

    assert.strictEqual(failed.length, 1)

    const [event] = failed

    assert.strictEqual(event.id, activeId)
    assert.strictEqual(event.reason, 'expired')
    assert.strictEqual(event.state, 'expired')
    assert.strictEqual(event.willRetry, false)
    assert(event.retryCount < event.retryLimit)
  })

  it('should pass on a thrown value that is not an Error as it was thrown', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    await boss.send(queue)

    const thrown = { code: 'not-an-error' }

    await boss.work(queue, { newJobCheckInterval: 100 }, async () => {
      throw thrown
    })

    await waitFor(() => failed.length === 1)

    assert.strictEqual(failed[0].reason, 'error')
    assert.strictEqual(failed[0].error, thrown)
  })

  it('should not emit for jobs failed with fail()', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const failed = collectFailed(boss)

    await boss.send(queue)

    const job = await boss.fetch(queue)

    await boss.fail(job.id)

    assert.strictEqual(failed.length, 0)
  })

  it('should emit a listener error as an error event and still record the failure', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, ...defaults })
    const queue = this.test.bossConfig.schema
    const schema = this.test.bossConfig.schema

    const listenerError = new Error('listener failed')
    const errors = []

    boss.on('error', error => errors.push(error))
    boss.on('failed', () => { throw listenerError })

    const jobId = await boss.send(queue)

    await boss.work(queue, { newJobCheckInterval: 100 }, async () => {
      throw new Error('handler failed')
    })

    await waitFor(() => errors.includes(listenerError))

    assert.strictEqual((await helper.getJobById(schema, jobId)).state, 'failed')
  })
})
