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

export interface LoreCandidate { id: string, title: string, text: string }
export interface RankedLore {
    id: string
    title: string
    similarities?: number[]
    similarity?: number
    titleMatch?: boolean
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
        cacheNamespace: 'lore-v1', signal, onDocumentMisses: count => { fresh = count }
    })
    // One contextual document per entry. Grouping the entire book would
    // invalidate every vector when a single entry changes.
    await processor.addTexts(catalog.map(({ id, title, text }) => ({ id, metadata: id, content: title + '\n' + text })))
    signal.throwIfAborted()
    const results = await processor.similaritySearchScoredBatch(queries.map(q => q.text))
    const scores = results.map(hits => new Map(hits.map(([entry, score]) => [entry.id, score])))
    const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase()
    const words = queries.map(q => normalize(q.text))
    const rows = catalog.map(({ id, title }) => {
        const similarities = scores.map(group => group.get(id))
        if (scores.length !== queries.length || !similarities.every(Number.isFinite)) throw new Error('Invalid embedding')
        const similarity = similarities.reduce((sum, value, i) => sum + queries[i].weight * value, 0)
        const name = normalize(title)
        const titleMatch = preferTitle && !!name && words.some(text => text.includes(name))
        return { id, title, similarity, similarities, titleMatch }
    })
    rows.sort((a, b) => Number(b.titleMatch) - Number(a.titleMatch) || b.similarity - a.similarity)
    return {
        rows,
        report: {
            model: processor.options.model,
            queries: queries.map(({ slot, role, weight }) => ({ slot, role, weight })),
            cached: catalog.length - fresh, fresh
        }
    }
}
