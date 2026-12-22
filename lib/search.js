/**
 * Searching the pre-replacement snapshot for the original-text tool.
 *
 * The snapshot keeps, per text unit, the original text, the final view that
 * was actually sent to the model (with `<replaced>` tags), and the layered
 * rule metadata. Searching the original is direct. Searching a replaced view
 * is mapped back to the original through boundary tracing; every depth's plain
 * view (plus the final tagged view) is consulted from highest to lowest, so a
 * phrase that only existed at an intermediate layer can still be located. The
 * traced text records which rule wrote each character, which lets a hit name
 * the layer file and line that produced it.
 *
 * `query` is literal text only (case-sensitive unless legacy direct callers set
 * `flags: 'i'`); regular-expression mode has been retired.
 */
import {
  compilePatternRegExp,
  decorateTrace,
  isWholeWordMatch,
  isValidDepth,
  normalizeRuleOptions,
  rewriteTextWithMap,
} from './replace.js'

export { rewriteTextWithMap }

export const DEFAULT_MAX_RESULTS = 5
export const HARD_MAX_RESULTS = 100
export const DEFAULT_CONTEXT_CHARS = 120
export const HARD_MAX_CONTEXT_CHARS = 2000
export const MAX_QUERY_LENGTH = 400
export const MAX_OUTPUT_CHARS = 6000
export const DEFAULT_MODE = 'literal'
export const DEFAULT_WHOLE_WORD = false

/** Clamp a snippet boundary so it never splits a UTF-16 surrogate pair. */
function safeStart(text, index) {
  if (index <= 0) return 0
  const code = text.charCodeAt(index)
  return code >= 0xDC00 && code <= 0xDFFF ? index - 1 : index
}

function safeEnd(text, index) {
  if (index >= text.length) return text.length
  const code = text.charCodeAt(index - 1)
  return code >= 0xD800 && code <= 0xDBFF ? index + 1 : index
}

/** Build a bounded excerpt around [start, end) with ellipses where context was cut. */
function excerpt(text, start, end, contextChars) {
  const from = safeStart(text, Math.max(0, start - contextChars))
  const to = safeEnd(text, Math.min(text.length, end + contextChars))
  if (contextChars === 0) return text.slice(from, to)
  return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`
}

function integerOption(value, name, fallback, minimum, maximum) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} 必须是 ${minimum}–${maximum} 之间的整数`)
  }
  return value
}

/** Rules whose replacement characters cover [start, end) in one traced view. */
function collectRuleRefs(ruleIds, start, end, rules) {
  const refs = []
  if (!Array.isArray(ruleIds)) return refs
  const seen = new Set()
  for (let index = start; index < end; index++) {
    const id = ruleIds[index]
    if (!Number.isInteger(id) || id < 0 || seen.has(id)) continue
    const rule = rules[id]
    if (rule === null || typeof rule !== 'object') continue
    seen.add(id)
    refs.push(rule)
  }
  return refs
}

/** Human-readable layer/file/line description of the rules behind a visible hit. */
function summarizeRuleRefs(refs) {
  const parts = []
  for (const ref of refs) {
    const bits = []
    if (Number.isInteger(ref.depth)) bits.push(`depth ${ref.depth}`)
    if (typeof ref.file === 'string' && ref.file.length > 0) {
      bits.push(Number.isInteger(ref.line) && ref.line > 0 ? `${ref.file}:${ref.line}` : ref.file)
    }
    if (bits.length > 0) parts.push(bits.join(' · '))
  }
  if (parts.length <= 3) return parts.join('；')
  return `${parts.slice(0, 3).join('；')}；等 ${parts.length} 条规则`
}

/** All non-overlapping, non-empty matches of one compiled pattern in text. */
function findMatches(regex, text, wholeWord) {
  const matches = []
  if (text.length === 0) return matches
  regex.lastIndex = 0
  let match
  while ((match = regex.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (end === start) {
      // Zero-length regex matches are ignored; advance to avoid an infinite loop.
      if (regex.lastIndex === start) {
        const codePoint = text.codePointAt(start)
        regex.lastIndex = start + (codePoint !== undefined && codePoint > 0xFFFF ? 2 : 1)
      }
      if (regex.lastIndex > text.length) break
      continue
    }
    if (wholeWord && !isWholeWordMatch(text, start, end)) continue
    matches.push({ start, end })
  }
  return matches
}

/**
 * Search one snapshot and render a bounded, model-readable answer.
 *
 * @param {{ units: { location: string, original: string, visible?: string }[], rules?: { from: string, to: string, depth?: number, file?: string, line?: number, mode?: string, flags?: string, whole_word?: boolean }[] }} snapshot
 * @param {string} query - text to look for; literal by default, regex when mode is "regex".
 * @param {{ maxResults?: number, contextChars?: number, mode?: 'literal' | 'regex', flags?: string, whole_word?: boolean, depth?: number }} [options]
 * @returns {{ text: string, total: number, shown: number }}
 */
export function searchSnapshot(snapshot, query, options = {}) {
  if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.units)) {
    throw new Error('没有可用的原文快照')
  }
  if (typeof query !== 'string') throw new Error('query 必须是字符串')
  if (query.trim().length === 0) throw new Error('query 不能为空或全为空白')
  const maxQueryLength = options.maxQueryLength ?? MAX_QUERY_LENGTH
  if (query.length > maxQueryLength) throw new Error(`query 过长（最多 ${maxQueryLength} 个字符），请改用更短的关键词`)
  if (query.length === 0) throw new Error('query 不能为空')

  const maxResults = integerOption(options.maxResults, 'max_results', DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS)
  const contextChars = integerOption(options.contextChars, 'context_chars', DEFAULT_CONTEXT_CHARS, 0, HARD_MAX_CONTEXT_CHARS)
  const maxOutputChars = integerOption(options.maxOutputChars, 'maxOutputChars', MAX_OUTPUT_CHARS, 1, Number.MAX_SAFE_INTEGER)
  if (options.depth !== undefined && !isValidDepth(options.depth)) throw new Error('depth 必须是 1–1000000 之间的整数')
  const depthFilter = options.depth
  const searchIn = options.searchIn === undefined ? 'all' : options.searchIn
  if (searchIn !== 'all' && searchIn !== 'original' && searchIn !== 'replacement') {
    throw new Error('search_in 只能是 all、original 或 replacement')
  }
  if (options.mode !== undefined && options.mode !== 'literal') {
    throw new Error('正则匹配已移除，只支持字面量查找（不要使用 mode:"regex"）')
  }
  const matchOptions = normalizeRuleOptions({
    flags: options.flags,
    whole_word: options.whole_word === undefined ? DEFAULT_WHOLE_WORD : options.whole_word,
  })
  const regex = compilePatternRegExp(query, matchOptions)
  const rules = Array.isArray(snapshot.rules) ? snapshot.rules : []

  /**
   * @type {{ location: string, source: 'original' | 'visible', start: number, end: number, original: string, finalLayer?: boolean, depth?: number, ruleRefs?: object[] }[]}
   */
  const hits = []

  for (const unit of snapshot.units) {
    if (unit === null || typeof unit !== 'object') continue
    const original = typeof unit.original === 'string' ? unit.original : ''
    if (original.length === 0) continue
    const location = typeof unit.location === 'string' ? unit.location : 'context'
    const unitHits = []
    const directIntervals = []

    // 1. Direct matches in the pre-replacement text (only without a depth filter).
    if (depthFilter === undefined && searchIn !== 'replacement') {
      for (const match of findMatches(regex, original, matchOptions.whole_word)) {
        directIntervals.push(match)
        unitHits.push({ location, source: 'original', start: match.start, end: match.end, original })
      }
    }

    // 2. Matches in replaced views, from the final tagged view down to depth 1.
    // With `depth` given, only that depth's layer is consulted and only hits
    // whose characters were written by rules of that depth are kept.
    const visible = typeof unit.visible === 'string' ? unit.visible : original
    if (rules.length > 0 && searchIn !== 'original') {
      const traced = rewriteTextWithMap(original, rules, {
        turn: Number.isInteger(unit.turn) ? unit.turn : 0,
        step: Number.isInteger(unit.step) ? unit.step : 0,
      })
      if (traced.layers.length > 0) {
        const decorated = decorateTrace(traced)
        // The decorated final view must be exactly the view that was sent. If
        // some future change desynchronises the two, skip reverse lookup rather
        // than return excerpts for the wrong text.
        if (decorated.text === visible && Array.isArray(traced.layers)) {
          const seenSpans = new Set()
          const layers = traced.layers.map((layer) => ({
            depth: layer.depth,
            text: layer.text,
            starts: layer.starts,
            ends: layer.ends,
            ruleIds: layer.ruleIds,
          }))
          // The highest (final) model-visible view includes <replaced> tags.
          layers[layers.length - 1] = {
            depth: layers[layers.length - 1].depth,
            text: decorated.text,
            starts: decorated.starts,
            ends: decorated.ends,
            ruleIds: decorated.ruleIds,
          }
          for (let layerIndex = layers.length - 1; layerIndex >= 0; layerIndex--) {
            const layer = layers[layerIndex]
            if (typeof layer.text !== 'string') continue
            if (depthFilter !== undefined && layer.depth !== depthFilter) continue
            for (const match of findMatches(regex, layer.text, matchOptions.whole_word)) {
              const mappedStart = layer.starts[match.start] ?? original.length
              const mappedEnd = layer.ends[match.end - 1] ?? original.length
              if (mappedStart >= original.length || mappedEnd <= mappedStart) continue
              const ruleRefs = collectRuleRefs(layer.ruleIds, match.start, match.end, rules)
              // search_in=replacement: only occurrences written by a rule (the
              // replacement output, including resolved backreferences/tags), never
              // unchanged original characters that happen to share the same view.
              if (searchIn === 'replacement' && ruleRefs.length === 0) continue
              if (depthFilter !== undefined && (ruleRefs.length === 0 || ruleRefs.some((ref) => ref.depth !== depthFilter))) continue
              const key = depthFilter === undefined ? `${mappedStart}:${mappedEnd}` : `${layer.depth}:${mappedStart}:${mappedEnd}`
              if (seenSpans.has(key)) continue
              // If the original span overlaps a direct hit, the visible-derived
              // hit adds nothing beyond the direct result.
              let covered = false
              for (const direct of directIntervals) {
                if (direct.start < mappedEnd && direct.end > mappedStart) { covered = true; break }
              }
              if (covered) continue
              seenSpans.add(key)
              unitHits.push({
                location,
                source: 'visible',
                start: mappedStart,
                end: mappedEnd,
                original,
                finalLayer: layerIndex === layers.length - 1,
                depth: layer.depth,
                ruleRefs,
              })
            }
          }
        }
      }
    }

    unitHits.sort((a, b) => a.start - b.start || (a.source === 'original' ? -1 : 1))
    hits.push(...unitHits)
  }

  const modeText = '字面量'
  const metaParts = ['mode=literal']
  if (matchOptions.flags.length > 0) metaParts.push(`flags=${matchOptions.flags}`)
  if (matchOptions.whole_word) metaParts.push('whole_word=true')
  if (depthFilter !== undefined) metaParts.push(`depth=${depthFilter}`)
  if (searchIn !== 'all') metaParts.push(`search_in=${searchIn}`)
  const wordText = matchOptions.whole_word ? '、整词匹配' : ''
  const scopeText = depthFilter === undefined
    ? '；各 depth 视图从高到低回溯'
    : `；depth=${depthFilter} 限定只检索该层规则写出的命中，不含原文直接命中`
  const displayQuery = query.length > 200 ? `${query.slice(0, 200)}…（query 共 ${query.length} 字符）` : query
  const header = [
    `原文检索 · query=${JSON.stringify(displayQuery)} · ${metaParts.join(' · ')}`,
    `数据来源：上一次模型请求发送前的原文快照（共 ${snapshot.units.length} 个可搜索文本块${scopeText}；按${modeText}匹配${matchOptions.flags.includes('i') ? '、忽略大小写' : '、区分大小写'}${wordText}）`,
  ]
  if (hits.length === 0) {
    header.push('', depthFilter === undefined
      ? '未找到命中。已检索原文及各 depth 的替换后视图。可以换一个更短或不同的关键词再试。'
      : `未找到命中。已只检索 depth ${depthFilter} 的规则替换视图；可去掉 depth 以搜索全部层与原文，或换一个关键词再试。`)
    return { text: header.join('\n'), total: 0, shown: 0 }
  }

  const selected = hits.slice(0, maxResults)
  const lines = [...header, '']
  let shown = 0
  for (const hit of selected) {
    let label = hit.source === 'visible' ? '按替换后的可见文本定位到原文' : '原文直接命中'
    if (hit.source === 'visible' && hit.finalLayer === false) label = `在 depth ${hit.depth} 层的替换视图中定位到原文`
    if (hit.source === 'visible' && hit.ruleRefs !== undefined && hit.ruleRefs.length > 0) {
      label += `（${summarizeRuleRefs(hit.ruleRefs)}）`
    }
    const body = excerpt(hit.original, hit.start, hit.end, contextChars)
    const block = `[${shown + 1}] ${hit.location} · ${label}\n${body}`
    if (lines.join('\n').length + block.length + 2 > maxOutputChars && shown > 0) break
    lines.push(block, '')
    shown++
  }
  lines.push(`共 ${hits.length} 处命中，显示 ${shown} 处。${hits.length > shown ? '可缩小 query，或调整 max_results / context_chars 后重试。' : ''}`)
  return { text: lines.join('\n'), total: hits.length, shown }
}
