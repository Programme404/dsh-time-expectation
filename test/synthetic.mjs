import { FEATURE_NAMES, FEATURE_VERSION } from '../lib/features.js'

const IDX = Object.fromEntries(FEATURE_NAMES.map((name, index) => [name, index]))
const COMPLEXITIES = ['simple', 'moderate', 'complex', 'very_complex']
const COMPLEXITY_FEATURE = {
  simple: 'complexitySimple',
  moderate: 'complexityModerate',
  complex: 'complexityComplex',
  very_complex: 'complexityVeryComplex',
}

export function syntheticSamples(count = 80) {
  const samples = []
  for (let index = 0; index < count; index += 1) {
    const complexity = COMPLEXITIES[index % COMPLEXITIES.length]
    const logChars = 2.4 + (index % 12) * 0.43
    const features = new Array(FEATURE_NAMES.length).fill(0)
    features[IDX.logBaseSeconds] = Math.log(420)
    features[IDX[COMPLEXITY_FEATURE[complexity]]] = 1
    features[IDX.logPromptChars] = logChars
    features[IDX.logPromptLines] = logChars - 0.7
    features[IDX.logFencedCodeBlocks] = index % 3 === 0 ? 1 : 0
    features[IDX.logHistoryCount] = Math.log1p(index)

    const residual = 0.74 * (logChars - 4.6)
      + (complexity === 'complex' ? 0.32 : complexity === 'simple' ? -0.28 : 0)
      + 0.07 * Math.sin(index * 1.3)
    const actualSeconds = Math.max(5, Math.round(420 * Math.exp(residual)))
    samples.push({
      messageId: `m-${index}`,
      at: 1_000 + index,
      baseSeconds: 420,
      actualSeconds,
      actualMs: actualSeconds * 1000,
      complexity,
      chars: Math.round(Math.exp(logChars) - 1),
      outcome: 'completed',
      featureVersion: FEATURE_VERSION,
      features,
      calibrationSource: 'llm-base',
    })
  }
  return samples
}
