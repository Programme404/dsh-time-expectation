import { countPromptChars, normalizePromptText } from './time.js'

export const FEATURE_VERSION = 'v1'

/**
 * Every value here is available at prediction time. Do not add post-hoc data
 * such as the final tool count, token usage, or whether the task succeeded.
 */
export const FEATURE_NAMES = Object.freeze([
  'logBaseSeconds',
  'complexitySimple',
  'complexityModerate',
  'complexityComplex',
  'complexityVeryComplex',
  'logPromptChars',
  'logPromptLines',
  'logFencedCodeBlocks',
  'logInlineCodeSpans',
  'logListItems',
  'logQuestionMarks',
  'hasLinkOrPath',
  'logRecentContextChars',
  'logHistoryCount',
  'historyMedianLogRatio',
  'historySameComplexityLogRatio',
  'historyRecentMeanLogRatio',
  'logSameComplexityCount',
])

const FEATURE_COUNT = FEATURE_NAMES.length

function finite(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

function log1pCount(count) {
  return Math.log1p(Math.max(0, count))
}

function median(values) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle]
}

function mean(values) {
  if (!Array.isArray(values) || values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function usableSample(sample) {
  return sample !== null
    && typeof sample === 'object'
    && sample.outcome === 'completed'
    && Number.isFinite(sample.baseSeconds)
    && sample.baseSeconds > 0
    && Number.isFinite(sample.actualSeconds)
    && sample.actualSeconds > 0
}

export function usableHistory(samples) {
  return Array.isArray(samples) ? samples.filter(usableSample) : []
}

export function logResidual(sample) {
  return Math.log(sample.actualSeconds / sample.baseSeconds)
}

export function medianResidualFor(samples, complexity, windowSize = 40) {
  const recent = usableHistory(samples).slice(-windowSize)
  if (recent.length === 0) return 0
  const same = recent.filter((sample) => sample.complexity === complexity)
  const selected = same.length >= 2 ? same : recent
  return finite(median(selected.map(logResidual)), 0)
}

/** Conservative statistical fallback used until the neural calibrator is accepted. */
export function shrunkResidualFor(samples, complexity, windowSize = 40) {
  const recent = usableHistory(samples).slice(-windowSize)
  if (recent.length === 0) return 0
  const same = recent.filter((sample) => sample.complexity === complexity)
  const selected = same.length >= 2 ? same : recent
  const residual = finite(median(selected.map(logResidual)), 0)
  const shrunk = residual * (selected.length / (selected.length + 5))
  return clamp(shrunk, -Math.log(2), Math.log(2))
}

function structuralFeatures(promptText, recentContext) {
  const text = normalizePromptText(promptText)
  const lines = text === '' ? 0 : text.split(/\r?\n/)
  const fenceCount = Math.floor(((text.match(/```/g) ?? []).length) / 2)
  const withoutFenced = text.replace(/```[\s\S]*?```/g, ' ')
  const inlineCode = (withoutFenced.match(/`[^`\n]*`/g) ?? []).length
  const listItems = lines.filter((line) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)).length
  const questions = (text.match(/[?？]/g) ?? []).length
  const hasLinkOrPath = /https?:\/\/|[A-Za-z]:\\|(?:^|[\s`'"(])[\w.-]+[\\/][\w./-]+/m.test(text) ? 1 : 0
  return {
    chars: countPromptChars(text),
    lines: lines.length,
    fencedCodeBlocks: fenceCount,
    inlineCodeSpans: inlineCode,
    listItems,
    questions,
    hasLinkOrPath,
    recentChars: countPromptChars(recentContext),
  }
}

/**
 * Build the frozen feature vector for one task. `historySamples` must contain
 * only tasks completed before this prediction was made.
 */
export function extractFeatures({
  promptText,
  recentContext = '',
  baseSeconds,
  complexity,
  historySamples = [],
}) {
  const base = Number.isFinite(baseSeconds) && baseSeconds > 0 ? baseSeconds : 1
  const structure = structuralFeatures(promptText, recentContext)
  const recent = usableHistory(historySamples).slice(-40)
  const residuals = recent.map(logResidual)
  const same = recent.filter((sample) => sample.complexity === complexity)
  const sameResiduals = same.map(logResidual)
  const lastFive = residuals.slice(-5)

  const features = [
    Math.log(base),
    complexity === 'simple' ? 1 : 0,
    complexity === 'moderate' ? 1 : 0,
    complexity === 'complex' ? 1 : 0,
    complexity === 'very_complex' ? 1 : 0,
    log1pCount(structure.chars),
    log1pCount(structure.lines),
    log1pCount(structure.fencedCodeBlocks),
    log1pCount(structure.inlineCodeSpans),
    log1pCount(structure.listItems),
    log1pCount(structure.questions),
    structure.hasLinkOrPath,
    log1pCount(structure.recentChars),
    log1pCount(recent.length),
    finite(median(residuals), 0),
    finite(median(sameResiduals), 0),
    finite(mean(lastFive), 0),
    log1pCount(same.length),
  ]

  if (features.length !== FEATURE_COUNT) throw new Error('feature vector size changed')
  return features.map((value) => finite(value, 0))
}

export function isValidFeatureVector(features, expectedLength = FEATURE_COUNT) {
  return Array.isArray(features)
    && features.length === expectedLength
    && features.every((value) => typeof value === 'number' && Number.isFinite(value))
}

export { FEATURE_COUNT }
