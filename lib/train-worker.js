import { parentPort, workerData } from 'node:worker_threads'

import { trainCandidate } from './trainer.js'

try {
  const result = trainCandidate(workerData.samples, workerData.options ?? {})
  parentPort?.postMessage(result)
} catch (error) {
  parentPort?.postMessage({
    accepted: false,
    reason: 'training-error',
    report: { error: String(error?.message ?? error) },
  })
}
