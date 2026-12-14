import type { Message } from '../storage/database.svelte'

export interface EmbeddingOptions {
    embedding?: boolean
    messageCount?: number
    weights?: number[]
    excludeOoc?: boolean
    preferTitle?: boolean
}

// Newest first: user, AI, previous user (excluded), AI. OOC-only turns leave 40:10.
export const defaultWeights = [50, 40, 0, 10, 5, 5, 5, 5]

export function embeddingWeights(options: EmbeddingOptions) {
    const count = Number.isInteger(options.messageCount) ? Math.max(1, Math.min(defaultWeights.length, options.messageCount)) : 4
    return defaultWeights.slice(0, count).map((fallback, i) => {
        const weight = options.weights?.[i]
        return Number.isFinite(weight) ? Math.min(100, Math.max(0, weight)) : fallback
    })
}

// Only strip explicit OOC directives. Match balanced parentheses so nested stage
// directions in an OOC block cannot leak into the embedding query.
export function withoutOoc(text: string) {
    const start = /[(（]\s*ooc\b/ig
    let result = '', cursor = 0
    for (let match; (match = start.exec(text));) {
        result += text.slice(cursor, match.index) + ' '
        let depth = 1
        cursor = start.lastIndex
        while (cursor < text.length && depth) {
            const ch = text[cursor++]
            if (ch === '(' || ch === '（') depth++
            if (ch === ')' || ch === '）') depth--
        }
        if (depth) return (result + text.slice(match.index)).trim()
        start.lastIndex = cursor
    }
    return (result + text.slice(cursor)).trim()
}

export function embeddingQueries(messages: Message[], options: EmbeddingOptions) {
    const weights = embeddingWeights(options)
    const queries: { slot: number, role: Message['role'], weight: number, text: string }[] = []
    let slot = 0
    for (let i = messages.length - 1; i >= 0 && slot < weights.length; i--) {
        const { disabled, isComment, role, data } = messages[i]
        if (disabled === 'allBefore') break
        if (disabled || isComment || (role !== 'char' && role !== 'user')) continue
        const weight = weights[slot++]
        const text = options.excludeOoc === false ? data?.trim() : withoutOoc(data ?? '')
        if (text && weight) queries.push({ slot, role, weight, text })
    }
    const sum = queries.reduce((total, q) => total + q.weight, 0)
    for (const query of queries) query.weight /= sum
    return queries
}

const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
const fullBonus = 0.12
const partBonus = 0.06

function script(text: string) {
    if (/\p{Script=Hangul}/u.test(text)) return 'ko'
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'cjk'
    if (/\p{Script=Latin}/u.test(text)) return 'latin'
    return 'other'
}

// Keep titles as data, never interpret activation keys or title text as regex.
function titleAliases(title: string) {
    const aliases = new Map<string, number>()
    const add = (name: string, bonus: number) => {
        if ([...name].length < 2 || !/\p{L}/u.test(name)) return
        aliases.set(name, Math.max(aliases.get(name) ?? 0, bonus))
    }
    const value = normalize(title)
    const main = value.replace(/\([^()]*\)/g, ' ').trim().replace(/\s+/g, ' ')
    const names = main.split('/')
    const primary = script(names[0])
    for (const group of value.matchAll(/\(([^()]*)\)/g)) {
        for (const part of group[1].split('/')) {
            // e.g. 노아 (Noa) is an alternate spelling; 노아 (평상복) is not.
            if (script(part) !== primary) names.push(part)
        }
    }
    for (const name of names) {
        const full = name.trim()
        add(full, fullBonus)
        for (const part of full.split(' ')) add(part, partBonus)
    }
    return aliases
}

const wordChar = /[\p{L}\p{M}\p{N}_]/u
const suffix = /^(?:이|가|은|는|을|를|와|과|의|도|만|에|에서|에게|한테|께|으로|로|랑|이랑|아|야|부터|까지|처럼|보다|라고|이라고|라는|이라는|에게서|한테서|하고|が|は|を|の|に|と|も)(?:는|도|만)?(?![\p{L}\p{M}\p{N}_])/u

function mentions(text: string, name: string) {
    for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + 1)) {
        if (i && wordChar.test(text[i - 1])) continue
        const end = i + name.length
        if (end === text.length || !wordChar.test(text[end]) || suffix.test(text.slice(end))) return true
    }
    return false
}

// Only the strongest hit in each message counts, regardless of repetition.
function aliasBonus(title: string, messages: { text: string, weight: number }[]) {
    const aliases = titleAliases(title)
    let total = 0
    for (const { text, weight } of messages) {
        let best = 0
        for (const [name, bonus] of aliases) {
            if (bonus > best && mentions(text, name)) best = bonus
            if (best === fullBonus) break
        }
        total += best * weight
    }
    return total
}

export interface LoreCandidate { id: string, title: string, text: string, hasTitle?: boolean }
export interface RankedLore {
    id: string
    title: string
    similarities?: number[]
    similarity?: number
    aliasBonus?: number
    rankScore?: number
}

export interface EmbeddingReport {
    model: string
    queries: Omit<ReturnType<typeof embeddingQueries>[number], 'text'>[]
    cached: number
    fresh: number
}

export async function rankByEmbedding(
    catalog: LoreCandidate[], queries: ReturnType<typeof embeddingQueries>, preferTitle: boolean, signal: AbortSignal
): Promise<{ rows: RankedLore[], report: EmbeddingReport }> {
    const { HypaProcessorV2 } = await import('./memory/hypamemoryv2')
    signal.throwIfAborted()
    let fresh = 0
    const processor = new HypaProcessorV2<string>({
        model: 'voyage-4-large', cacheNamespace: 'lore-v1', signal, onDocumentMisses: count => { fresh = count }
    })
    await processor.addTexts(catalog.map(({ id, title, text }) => ({ id, content: title + '\n' + text })))
    signal.throwIfAborted()
    const results = await processor.similaritySearchScoredBatch(queries.map(q => q.text))
    const scores = results.map(hits => new Map(hits.map(([entry, score]) => [entry.id, score])))
    const messages = queries.map(q => ({ text: normalize(q.text), weight: q.weight }))
    const rows = catalog.map(({ id, title, hasTitle }) => {
        const similarities = scores.map(group => group.get(id))
        if (scores.length !== queries.length || !similarities.every(Number.isFinite)) throw new Error('Invalid embedding')
        const similarity = similarities.reduce((sum, value, i) => sum + queries[i].weight * value, 0)
        const bonus = preferTitle && hasTitle !== false ? aliasBonus(title, messages) : 0
        return { id, title, similarity, similarities, aliasBonus: bonus, rankScore: similarity + bonus }
    })
    rows.sort((a, b) => b.rankScore - a.rankScore)
    return {
        rows,
        report: {
            model: processor.options.model,
            queries: queries.map(({ slot, role, weight }) => ({ slot, role, weight })),
            cached: catalog.length - fresh, fresh
        }
    }
}
