import { FEATURE_NAMES, FEATURE_VERSION, isValidFeatureVector } from './features.js'

export const MODEL_VERSION = 'residual-mlp-v1'

function mulberry32(seed) {
  let state = seed >>> 0
  return function random() {
    state = (state + 0x6D2B79F5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function gaussian(random) {
  let u = 0
  let v = 0
  while (u === 0) u = random()
  while (v === 0) v = random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

function sigmoid(value) {
  if (value >= 0) {
    const z = Math.exp(-value)
    return 1 / (1 + z)
  }
  const z = Math.exp(value)
  return z / (1 + z)
}

function silu(value) {
  return value * sigmoid(value)
}

function siluDerivative(value) {
  const sig = sigmoid(value)
  return sig * (1 + value * (1 - sig))
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

export function computeNormalizer(featureRows) {
  const count = featureRows.length
  const dimensions = featureRows[0]?.length ?? 0
  const mean = new Array(dimensions).fill(0)
  const std = new Array(dimensions).fill(0)
  for (const row of featureRows) {
    for (let d = 0; d < dimensions; d += 1) mean[d] += row[d]
  }
  for (let d = 0; d < dimensions; d += 1) mean[d] /= Math.max(1, count)
  for (const row of featureRows) {
    for (let d = 0; d < dimensions; d += 1) {
      const diff = row[d] - mean[d]
      std[d] += diff * diff
    }
  }
  for (let d = 0; d < dimensions; d += 1) {
    std[d] = Math.sqrt(std[d] / Math.max(1, count))
    if (!Number.isFinite(std[d]) || std[d] < 1e-6) std[d] = 1
  }
  return { mean, std }
}

function normalizeVector(features, mean, std) {
  const dimensions = mean.length
  const normalized = new Array(dimensions)
  for (let d = 0; d < dimensions; d += 1) {
    normalized[d] = clamp((features[d] - mean[d]) / std[d], -5, 5)
  }
  return normalized
}

function createNetwork(dimensions, hiddenSize, seed) {
  const random = mulberry32(seed)
  const w1Size = hiddenSize * dimensions
  const b1Offset = w1Size
  const vOffset = b1Offset + hiddenSize
  const linearOffset = vOffset + hiddenSize
  const biasOffset = linearOffset + dimensions
  const params = new Float64Array(biasOffset + 1)
  const initializationScale = Math.sqrt(2 / (dimensions + 1))
  for (let index = 0; index < w1Size; index += 1) {
    params[index] = gaussian(random) * initializationScale
  }
  return { params, w1Size, b1Offset, vOffset, linearOffset, biasOffset }
}

function forward(network, normalized, dimensions, hiddenSize, pre, hidden) {
  const { params, b1Offset, vOffset, linearOffset, biasOffset } = network
  let value = params[biasOffset]
  for (let d = 0; d < dimensions; d += 1) value += params[linearOffset + d] * normalized[d]
  for (let h = 0; h < hiddenSize; h += 1) {
    let sum = params[b1Offset + h]
    const row = h * dimensions
    for (let d = 0; d < dimensions; d += 1) sum += params[row + d] * normalized[d]
    pre[h] = sum
    const activation = silu(sum)
    hidden[h] = activation
    value += params[vOffset + h] * activation
  }
  return value
}

function fitMember(rows, dimensions, hiddenSize, seed, options) {
  const network = createNetwork(dimensions, hiddenSize, seed)
  const { params, b1Offset, vOffset, linearOffset, biasOffset } = network
  const parameterCount = params.length
  const firstMoment = new Float64Array(parameterCount)
  const secondMoment = new Float64Array(parameterCount)
  const gradient = new Float64Array(parameterCount)
  const pre = new Float64Array(hiddenSize)
  const hidden = new Float64Array(hiddenSize)
  const {
    epochs = 260,
    learningRate = 0.003,
    weightDecay = 0.01,
    huberDelta = 0.75,
    beta1 = 0.9,
    beta2 = 0.999,
    epsilon = 1e-8,
  } = options
  const totalWeight = rows.reduce((sum, row) => sum + row.weight, 0) || 1

  for (let epoch = 1; epoch <= epochs; epoch += 1) {
    gradient.fill(0)
    for (const row of rows) {
      const prediction = forward(network, row.normalized, dimensions, hiddenSize, pre, hidden)
      const error = prediction - row.target
      const delta = Math.abs(error) <= huberDelta ? error : Math.sign(error) * huberDelta
      const de = delta * row.weight / totalWeight
      gradient[biasOffset] += de
      for (let d = 0; d < dimensions; d += 1) {
        gradient[linearOffset + d] += de * row.normalized[d]
      }
      for (let h = 0; h < hiddenSize; h += 1) {
        gradient[vOffset + h] += de * hidden[h]
        const hiddenGradient = de * params[vOffset + h] * siluDerivative(pre[h])
        gradient[b1Offset + h] += hiddenGradient
        const rowOffset = h * dimensions
        for (let d = 0; d < dimensions; d += 1) {
          gradient[rowOffset + d] += hiddenGradient * row.normalized[d]
        }
      }
    }

    const progress = (epoch - 1) / Math.max(1, epochs - 1)
    const rate = learningRate * (0.1 + 0.9 * (1 - progress))
    const bias1Correction = 1 - Math.pow(beta1, epoch)
    const bias2Correction = 1 - Math.pow(beta2, epoch)
    for (let index = 0; index < parameterCount; index += 1) {
      const grad = gradient[index]
      firstMoment[index] = beta1 * firstMoment[index] + (1 - beta1) * grad
      secondMoment[index] = beta2 * secondMoment[index] + (1 - beta2) * grad * grad
      const firstHat = firstMoment[index] / bias1Correction
      const secondHat = secondMoment[index] / bias2Correction
      const isBias = (index >= b1Offset && index < vOffset) || index === biasOffset
      const decay = isBias ? 0 : weightDecay
      params[index] -= rate * (firstHat / (Math.sqrt(secondHat) + epsilon) + decay * params[index])
    }
  }

  return Array.from(params)
}

/**
 * Fit a small residual MLP ensemble. Each member predicts a correction in
 * natural-log seconds relative to the LLM base estimate.
 */
export function fitMlpModel(samples, options = {}) {
  const featureRows = samples.map((sample) => sample.features)
  const dimensions = featureRows[0]?.length ?? FEATURE_NAMES.length
  const hiddenSize = Number.isInteger(options.hiddenSize) ? options.hiddenSize : 16
  const seeds = Array.isArray(options.seeds) && options.seeds.length > 0 ? options.seeds : [11, 29, 47]
  const halfLife = Number.isFinite(options.halfLife) && options.halfLife > 0 ? options.halfLife : 50
  const { mean, std } = computeNormalizer(featureRows)
  const count = samples.length
  const rows = samples.map((sample, index) => {
    const target = clamp(Math.log(sample.actualSeconds / sample.baseSeconds), -4, 4)
    const age = count - 1 - index
    const weight = Math.pow(0.5, age / halfLife)
    return {
      normalized: normalizeVector(sample.features, mean, std),
      target,
      weight,
    }
  })
  const members = seeds.map((seed) => ({
    seed,
    params: fitMember(rows, dimensions, hiddenSize, seed, options),
  }))
  return {
    modelVersion: MODEL_VERSION,
    featureVersion: FEATURE_VERSION,
    featureNames: [...FEATURE_NAMES],
    hiddenSize,
    mean,
    std,
    members,
    sampleCount: count,
  }
}

export function isValidModel(model) {
  if (!model || typeof model !== 'object') return false
  if (model.modelVersion !== MODEL_VERSION || model.featureVersion !== FEATURE_VERSION) return false
  if (!Array.isArray(model.featureNames) || model.featureNames.length !== FEATURE_NAMES.length) return false
  if (!Array.isArray(model.mean) || !Array.isArray(model.std)) return false
  if (!Array.isArray(model.members) || model.members.length === 0) return false
  const dimensions = model.featureNames.length
  const hidden = model.hiddenSize
  if (!Number.isInteger(hidden) || hidden < 1) return false
  const expected = hidden * dimensions + hidden + hidden + dimensions + 1
  if (model.mean.length !== dimensions || model.std.length !== dimensions) return false
  if (model.mean.some((v) => !Number.isFinite(v)) || model.std.some((v) => !Number.isFinite(v) || v <= 0)) return false
  return model.members.every((member) => Array.isArray(member.params)
    && member.params.length === expected
    && member.params.every((value) => Number.isFinite(value)))
}

/** Average the residual (natural-log seconds) over the ensemble. */
export function predictResidual(model, features) {
  if (!isValidModel(model)) throw new Error('invalid residual MLP model')
  if (!isValidFeatureVector(features, model.featureNames.length)) throw new Error('invalid feature vector')
  const normalized = normalizeVector(features, model.mean, model.std)
  const dimensions = model.featureNames.length
  const hiddenSize = model.hiddenSize
  const pre = new Float64Array(hiddenSize)
  const hidden = new Float64Array(hiddenSize)
  let total = 0
  for (const member of model.members) {
    const fakeNetwork = {
      params: member.params,
      b1Offset: hiddenSize * dimensions,
      vOffset: hiddenSize * dimensions + hiddenSize,
      linearOffset: hiddenSize * dimensions + hiddenSize * 2,
      biasOffset: hiddenSize * dimensions + hiddenSize * 2 + dimensions,
    }
    total += forward(fakeNetwork, normalized, dimensions, hiddenSize, pre, hidden)
  }
  return total / model.members.length
}
