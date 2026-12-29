import { diffChars } from "diff"
import { tokenize } from "../tokenizer"
import type { PromptTokenBreakdown, PromptTokenSource, TokenDetail } from "../storage/database.svelte"

type MessageText = {role: string, content: string}
type Part = {source: PromptTokenSource, content: string, reason?: TokenDetail['reason']}

function editedParts(original: string, text: string, parts: Part[]): Part[] | undefined {
    if (!original || !text || !parts?.length) return
    // Fast path for wrappers and long insertions. Avoid an unbounded diff on a large prompt.
    let prefix = 0, suffix = 0
    const limit = Math.min(original.length, text.length)
    while (prefix < limit && original[prefix] === text[prefix]) prefix++
    while (suffix < limit - prefix && original.at(-1 - suffix) === text.at(-1 - suffix)) suffix++
    // Do not split a surrogate pair when two emoji share a leading code unit.
    if (prefix && /[\uD800-\uDBFF]/.test(original[prefix - 1])) prefix--
    if (suffix && /[\uDC00-\uDFFF]/.test(original[original.length - suffix])) suffix--
    const at = text.indexOf(original)
    if (at >= 0 && original.length < 4 && text.length > original.length + 16) return
    const ranges: {start: number, end: number, added?: string}[] = []
    const insert = (value: string) => {
        if (value) ranges.push({start: 0, end: 0, added: value})
    }
    if (at >= 0) {
        insert(text.slice(0, at))
        ranges.push({start: 0, end: original.length})
        insert(text.slice(at + original.length))
    } else if (prefix + suffix === limit ||
        (prefix + suffix >= Math.max(8, limit * 0.85) && Math.abs(original.length - text.length) > 128)) {
        ranges.push({start: 0, end: prefix})
        insert(text.slice(prefix, text.length - suffix))
        ranges.push({start: original.length - suffix, end: original.length})
    } else {
        if (Math.abs(original.length - text.length) > 128 || Math.max(original.length, text.length) > 200_000) return
        const changes = diffChars(original, text, {maxEditLength: 128})
        if (!changes) return
        let offset = 0, retained = 0, longest = 0
        for (const change of changes) {
            if (change.added) insert(change.value)
            else {
                const end = offset + change.value.length
                if (!change.removed) {
                    ranges.push({start: offset, end})
                    retained += change.value.length
                    longest = Math.max(longest, change.value.length)
                }
                offset = end
            }
        }
        if (retained < limit * 0.65 || longest < Math.min(8, limit)) return
    }

    // Map unchanged spans back across the original merged system blocks.
    const spans: {start: number, end: number, part: Part}[] = []
    let cursor = 0
    for (const part of parts) {
        const value = part.content.trim()
        if (!value) continue
        const start = original.indexOf(value, cursor)
        if (start < 0) return
        cursor = start + value.length
        spans.push({start, end: cursor, part})
    }
    const result: Part[] = []
    for (const range of ranges) {
        if (range.added) {
            result.push({source: 'script', reason: 'edited', content: range.added})
            continue
        }
        for (const span of spans) {
            const start = Math.max(span.start, range.start), end = Math.min(span.end, range.end)
            if (start < end) result.push({...span.part, content: original.slice(start, end)})
        }
    }
    return result.length ? result : undefined
}

// Reserve exact matches first so an insertion cannot steal a later message's source.
export function matchSourcesAfterEdit(before: MessageText[], sources: Part[][], after: MessageText[]): Part[][] {
    const key = (m: MessageText) => m.role + '\0' + m.content
    const indices = new Map<string, number[]>()
    const unused = new Set(before.map((_, i) => i))
    before.forEach((message, i) => {
        const id = key(message)
        if (!indices.has(id)) indices.set(id, [])
        indices.get(id).push(i)
    })
    const matches = after.map(message => {
        const i = indices.get(key(message))?.shift()
        if (i === undefined) return
        unused.delete(i)
        return sources[i] ?? []
    })
    // Prefer unique intact originals, even after a role change or reorder.
    // Cap searches for very long chats and use positional comparisons for bulk edits.
    const pending = [...unused]
    if (!pending.length && before.length === after.length) return matches
    after.forEach((message, i) => {
        if (matches[i]) return
        const candidates = pending.length <= 128 ? pending : [i]
        const found = candidates.filter(j => unused.has(j) && before[j].content &&
            (message.content === before[j].content ||
                (message.role === before[j].role && message.content.includes(before[j].content))))
        if (found.length !== 1) return
        const j = found[0]
        const parts = editedParts(before[j].content, message.content, sources[j])
        if (parts) {
            matches[i] = parts
            unused.delete(j)
        }
    })
    const remaining = [...unused]
    const changed = matches.flatMap((match, i) => match ? [] : [i])
    if (remaining.length === changed.length) {
        changed.forEach((i, k) => {
            const j = remaining[k]
            if (before[j].role !== after[i].role) return
            const parts = editedParts(before[j].content, after[i].content, sources[j])
            if (parts) {
                matches[i] = parts
                unused.delete(j)
            }
        })
    }
    return matches.map((parts, i): Part[] => parts ?? [{
        source: unused.size ? 'other' : 'script',
        reason: unused.size ? 'unmatched' : 'inserted',
        content: after[i].content
    }])
}

// Splits each sent message's token count across the prompt blocks it was built from.
// Messages merged from several blocks are split by each block's own token count, so the total always equals inputTokens.
export async function getPromptTokenBreakdown(sources: Part[][], chatTokenCounts: number[], countText = tokenize, report?: (index: number, source: TokenDetail["source"], reason: TokenDetail["reason"], tokens: number) => void){
    const breakdown:PromptTokenBreakdown = {}
    const add = (index: number, part: Part, tokens: number) => {
        if(tokens > 0){
            const { source } = part
            if (source === 'script' || source === 'other') report?.(index, source, part.reason ?? 'unknown', tokens)
            breakdown[source] = (breakdown[source] ?? 0) + tokens
        }
    }

    for(let i=0;i<chatTokenCounts.length;i++){
        const count = chatTokenCounts[i]
        const parts = sources[i]
        if(count === 0){
            continue
        }
        if(!parts || parts.length === 0){
            add(i, {source: 'other', content: ''}, count)
            continue
        }
        if(parts.every((part) => part.source === parts[0].source)){
            add(i, parts[0], count)
            continue
        }

        const partTokens:number[] = []
        for(const part of parts){
            // the sent message is trimmed as a whole, so padding inside a block would skew the split
            partTokens.push(await countText(part.content.trim()))
        }
        const partTotal = partTokens.reduce((a, b) => a + b, 0)
        if(partTotal === 0){
            add(i, parts[0], count)
            continue
        }
        let assigned = 0
        let largest = 0
        const shares = partTokens.map((tokens, j) => {
            const share = Math.floor(count * tokens / partTotal)
            assigned += share
            if(tokens > partTokens[largest]){
                largest = j
            }
            return share
        })
        shares[largest] += count - assigned
        for(let j=0;j<parts.length;j++){
            add(i, parts[j], shares[j])
        }
    }

    return breakdown
}

export async function getPromptTokenReport(sources: Part[][], counts: number[], roles: string[], countText = tokenize) {
    // Removed messages have zero tokens. Store positions, never copies of the prompt.
    const details = new Map<string, TokenDetail>()
    let message = 0
    const positions = counts.map(count => count > 0 ? ++message : 0)
    const tokenBreakdown = await getPromptTokenBreakdown(sources, counts, countText, (index, source, reason, tokens) => {
        const key = index + ':' + source + ':' + reason
        const existing = details.get(key)
        if (existing) existing.tokens += tokens
        else details.set(key, { message: positions[index], role: roles[index], source, reason, tokens })
    })
    return { tokenBreakdown, tokenDetails: details.size ? [...details.values()] : undefined }
}
