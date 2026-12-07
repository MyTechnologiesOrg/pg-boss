const failureReasons = {
  error: 'error',
  timeout: 'timeout',
  stopped: 'stopped',
  expired: 'expired'
}

const mapFailedAttempt = (row, reason, error) => ({
  id: row.id,
  name: row.name,
  data: row.data,
  state: row.state,
  retryCount: row.retry_count,
  retryLimit: row.retry_limit,
  startedOn: row.started_on,
  completedOn: row.completed_on,
  reason,
  error
})

module.exports = {
  failureReasons,
  mapFailedAttempt
}
