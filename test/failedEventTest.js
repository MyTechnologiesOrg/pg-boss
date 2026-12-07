const assert = require('assert')
const delay = require('delay')
const helper = require('./testHelper')

const waitFor = async (predicate, timeoutMilliseconds = 8000) => {
  const deadline = Date.now() + timeoutMilliseconds
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error('waitFor() - condition not met before the deadline')
    }
    await delay(50)
  }
}

const recordFailures = (boss) => {
  const failures = []
  boss.on('failed', (failure) => failures.push(failure))
  return failures
}

describe('failed event', function () {
  it('reports a handler error with the state and retry counts the fail left', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const failures = recordFailures(boss)
    const queue = 'failed-event-error'
    const thrown = new Error('handler failed')

    const jobId = await boss.send(queue, { value: 1 }, { retryLimit: 1, retryDelay: 60 })
    await boss.work(queue, { newJobCheckInterval: 200 }, async () => {
      throw thrown
    })

    await waitFor(() => failures.length === 1)
    await boss.offWork(queue)

    const [failure] = failures
    assert.strictEqual(failure.id, jobId)
    assert.strictEqual(failure.name, queue)
    assert.deepStrictEqual(failure.data, { value: 1 })
    assert.strictEqual(failure.reason, 'error')
    assert.strictEqual(failure.state, 'retry')
    assert.strictEqual(failure.retryCount, 0)
    assert.strictEqual(failure.retryLimit, 1)
    assert.strictEqual(failure.error, thrown)

    const job = await boss.getJobById(jobId)
    assert.strictEqual(job.state, 'retry')
    // startedOn keeps the database's microseconds, which a Date would drop
    assert.match(failure.startedOn, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    assert.strictEqual(failure.startedOn.slice(0, 23), job.startedon.toISOString().slice(0, 23))
  })

  it('reports a handler error on the last attempt as failed', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const failures = recordFailures(boss)
    const queue = 'failed-event-terminal'

    const jobId = await boss.send(queue, null, { retryLimit: 0 })
    await boss.work(queue, { newJobCheckInterval: 200 }, async () => {
      throw new Error('last attempt failed')
    })

    await waitFor(() => failures.length === 1)

    assert.strictEqual(failures[0].id, jobId)
    assert.strictEqual(failures[0].state, 'failed')
    assert.strictEqual(failures[0].retryCount, 0)
    assert.strictEqual(failures[0].retryLimit, 0)
    assert.notStrictEqual(failures[0].completedOn, null)
  })

  it('reports a handler timeout as a timeout, once, even when the handler finishes later', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const failures = recordFailures(boss)
    const queue = 'failed-event-timeout'
    let handlerFinished = false

    const jobId = await boss.send(queue, null, { expireInSeconds: 1, retryLimit: 0 })
    await boss.work(queue, { newJobCheckInterval: 200 }, async () => {
      await delay(1800)
      handlerFinished = true
    })

    await waitFor(() => handlerFinished)
    await delay(200)

    assert.strictEqual(failures.length, 1)
    assert.strictEqual(failures[0].id, jobId)
    assert.strictEqual(failures[0].reason, 'timeout')
    assert.strictEqual(failures[0].state, 'failed')
    assert.strictEqual(failures[0].error.message, 'handler execution exceeded 1000ms')
    assert.strictEqual((await boss.getJobById(jobId)).state, 'failed')
  })

  it('reports an error a handler throws with the timeout text as an error, not a timeout', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const failures = recordFailures(boss)
    const queue = 'failed-event-timeout-lookalike'

    await boss.send(queue, null, { retryLimit: 0 })
    await boss.work(queue, { newJobCheckInterval: 200 }, async () => {
      throw new Error('handler execution exceeded 1000ms')
    })

    await waitFor(() => failures.length === 1)

    assert.strictEqual(failures[0].reason, 'error')
  })

  it('reports one event per job when a batch handler fails', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const failures = recordFailures(boss)
    const queue = 'failed-event-batch'

    const jobIds = await Promise.all([boss.send(queue, null, { retryLimit: 0 }), boss.send(queue, null, { retryLimit: 0 })])
    await boss.work(queue, { newJobCheckInterval: 200, batchSize: 2 }, async () => {
      throw new Error('batch failed')
    })

    await waitFor(() => failures.length === 2)

    assert.deepStrictEqual(failures.map(failure => failure.id).sort(), [...jobIds].sort())
    assert(failures.every(failure => failure.reason === 'error' && failure.state === 'failed'))
  })

  it('reports jobs failed by stop({ failActive: true }) as stopped', async function () {
    const boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const failures = recordFailures(boss)
    const queue = 'failed-event-stopped'
    let handlerStarted = false

    const jobId = await boss.send(queue, null, { retryLimit: 0, expireInSeconds: 60 })
    await boss.work(queue, { newJobCheckInterval: 200 }, async () => {
      handlerStarted = true
      await delay(5000)
    })

    await waitFor(() => handlerStarted)
    await boss.stop({ graceful: false, failActive: true, wait: true })

    assert.strictEqual(failures.length, 1)
    assert.strictEqual(failures[0].id, jobId)
    assert.strictEqual(failures[0].reason, 'stopped')
    assert.strictEqual(failures[0].state, 'failed')
    assert.strictEqual(failures[0].error.message, 'pg-boss stopped before the job finished')
  })

  it('reports jobs that maintenance expires, with no error, and a retry as retry', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const failures = recordFailures(boss)
    const terminalQueue = 'failed-event-expired'
    const retryQueue = 'failed-event-expired-retry'

    const terminalJobId = await boss.send(terminalQueue, { value: 2 }, { expireInSeconds: 1, retryLimit: 0 })
    const retryJobId = await boss.send(retryQueue, null, { expireInSeconds: 1, retryLimit: 1, retryDelay: 60 })
    await boss.fetch(terminalQueue)
    await boss.fetch(retryQueue)
    await delay(1500)

    await boss.boss.expire()

    const terminal = failures.find(failure => failure.id === terminalJobId)
    const retry = failures.find(failure => failure.id === retryJobId)
    assert.strictEqual(failures.length, 2)
    assert.strictEqual(terminal.reason, 'expired')
    assert.strictEqual(terminal.state, 'expired')
    assert.strictEqual(terminal.name, terminalQueue)
    assert.deepStrictEqual(terminal.data, { value: 2 })
    assert.strictEqual(terminal.error, undefined)
    assert.match(terminal.startedOn, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    assert.strictEqual(retry.state, 'retry')
    assert.strictEqual(retry.retryCount, 0)

    await boss.boss.expire()
    assert.strictEqual(failures.length, 2)
  })

  it('keeps failing jobs when a failed listener throws, and reports the throw as an error', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const listenerErrors = []
    const queue = 'failed-event-listener-throws'
    const listenerError = new Error('listener failed')

    boss.on('error', (error) => listenerErrors.push(error))
    boss.on('failed', () => {
      throw listenerError
    })

    const jobIds = await Promise.all([boss.send(queue, null, { retryLimit: 0 }), boss.send(queue, null, { retryLimit: 0 })])
    await boss.work(queue, { newJobCheckInterval: 200, teamSize: 2, teamConcurrency: 2 }, async () => {
      throw new Error('handler failed')
    })

    await waitFor(async () => {
      const jobs = await Promise.all(jobIds.map(id => boss.getJobById(id)))
      return jobs.every(job => job.state === 'failed')
    })

    assert.strictEqual(listenerErrors.filter(error => error === listenerError).length, 2)
  })

  it('getJobAttempt() gives a handler the attempt the failed event later names', async function () {
    const boss = this.test.boss = await helper.start({ ...this.test.bossConfig, noSupervisor: true })
    const failures = recordFailures(boss)
    const queue = 'failed-event-attempt'
    let attempt = null

    const jobId = await boss.send(queue, null, { retryLimit: 0 })
    await boss.work(queue, { newJobCheckInterval: 200 }, async (job) => {
      attempt = boss.getJobAttempt(job)
      throw new Error('handler failed')
    })

    await waitFor(() => failures.length === 1)

    assert.deepStrictEqual(attempt, { id: jobId, startedOn: failures[0].startedOn })
    assert.strictEqual(boss.getJobAttempt({ id: jobId }), null)
  })
})
