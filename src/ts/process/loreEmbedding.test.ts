import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { character, Message } from '../storage/database.svelte'
import { loreRequestText } from './scripts'
import { embeddingQueries, embeddingWeights, rankByEmbedding, withoutOoc } from './loreEmbedding'
import { prepareLore, finishLore, recentLore, recentLoreMessages } from './loreAssistant'
import { get } from 'svelte/store'
import { hypaVectorCache } from './memory/hypamemory'

const { api, db, disk } = vi.hoisted(() => ({
    api: vi.fn(), db: { hypaModel: 'voyageContext4', voyageApiKey: 'test' }, disk: new Map()
}))
vi.mock('../storage/database.svelte', () => ({ getDatabase: () => db }))
vi.mock('../globalApi.svelte', () => ({ globalFetch: api, forageStorage: { createAuth: async () => 'test' } }))
vi.mock('../storage/persistentKv', () => ({
    makeHashedStorageKey: async (prefix: string, key: string) => prefix + key,
    readPersistentJsonMany: async () => disk,
    bulkWritePersistentJson: async (rows: any[]) => rows.forEach(r => disk.set(r.key, r.value))
}))
vi.mock('../tokenizer', () => ({ countVoyageTokens: (text: string) => text.length }))
vi.mock('./transformers', () => ({}))
vi.mock('../platform', () => ({ isMobile: false }))
vi.mock('../util', () => ({}))
vi.mock('../stores.svelte', () => ({}))
vi.mock('../alert', () => ({}))
vi.mock('../../lang', () => ({}))
vi.mock('../parser/parser.svelte', () => ({ risuChatParser: (text: string) => text }))
vi.mock('../parser/assetListHydration', () => ({ hydrateAssetListsForCbs: async () => {} }))
vi.mock('./modules', () => ({ getModuleRegexScripts: () => [{ type: 'editprocess', in: '<status>.*?</status>', out: '' }] }))
vi.mock('./scriptings', () => ({}))
vi.mock('../plugins/plugins.svelte', () => ({}))
vi.mock('./triggers', () => ({}))

const user = (data: string): Message => ({ role: 'user', data })
const ai = (data: string): Message => ({ role: 'char', data })
const signal = () => new AbortController().signal
const catalog = [
    { id: 'l0', title: '유우카', text: '회계' },
    { id: 'l1', title: '노아', text: '서기' }
]

afterEach(() => { vi.unstubAllGlobals() })

beforeEach(() => {
    disk.clear()
    hypaVectorCache.clear()
    db.hypaModel = 'voyageContext4'
    db.voyageApiKey = 'test'
    api.mockReset().mockImplementation(async (_url, { body }) => ({
        ok: true, data: { data: body.input.map((text: string, index: number) => ({
            index, embedding: text.includes('서기') ? [1, 0] : [0, 1]
        })).reverse() }
    }))
})

it('preserves ordinary parentheses and strips only OOC including nested or multiline instructions', () => {
    expect(withoutOoc('(조용히) 노아 ( oOc : 계속 (한 줄)\n써줘)')).toBe('(조용히) 노아')
    expect(withoutOoc('（OOC：계속）유우카 (OOC: a)')).toBe('유우카')
    expect(withoutOoc('(OOC: incomplete')).toBe('(OOC: incomplete')
})

it('renormalizes the latest four slots, including repeated continuations and disabled history', async () => {
    expect(embeddingWeights({})).toEqual([50, 40, 0, 10])
    expect(embeddingWeights({ weights: [40, 35, 15, 10] })).toEqual([40, 35, 15, 10])
    const input = [user('old'), ai('1'), user('2'), ai('3'), user('(OOC: 다음)')]
    const queries = embeddingQueries(await recentLoreMessages(input, pass, signal()), {})
    expect(queries.map(q => q.weight)).toEqual([0.8, 0.2])
    expect(queries.map(q => q.text)).toEqual(['3', '1'])
    input[2] = user('(ooc: a)')
    expect(embeddingQueries(input, {}).map(q => q.weight)).toEqual([0.8, 0.2])
    expect(embeddingQueries(input, { excludeOoc: false, messageCount: 1 })[0].text).toBe('(OOC: 다음)')
    expect(embeddingQueries(input, { weights: [0, 0, 0, 0] })).toEqual([])
    expect(embeddingQueries([...input, { ...user('reset'), disabled: 'allBefore' }, { ...ai('hidden'), isComment: true }], {})).toEqual([])
})

it('pins lore to Voyage Large, uses indexed document/query responses and never gives titles absolute priority', async () => {
    const q = embeddingQueries([ai('회계'), user('유우카와 서기를 찾자')], { weights: [80, 20] })
    const first = await rankByEmbedding(catalog, q, false, signal())
    expect(first.rows[0]).toMatchObject({ id: 'l1', similarity: 0.8, similarities: [1, 0] })
    expect(first.report).toMatchObject({ model: 'voyage-4-large', fresh: 2, cached: 0 })
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[0][0]).toBe('https://api.voyageai.com/v1/embeddings')
    expect(api.mock.calls[0][1]).toMatchObject({
        headers: { Authorization: 'Bearer test' },
        body: { input: ['유우카\n회계', '노아\n서기'], input_type: 'document', model: 'voyage-4-large' }
    })
    expect(api.mock.calls[1][1].body).toEqual({ input: ['유우카와 서기를 찾자', '회계'], input_type: 'query', model: 'voyage-4-large' })
    expect(db.hypaModel).toBe('voyageContext4')
    hypaVectorCache.clear()
    const second = await rankByEmbedding(catalog, q, true, signal())
    expect(second.rows[0].id).toBe('l1')
    expect(second.rows[1].aliasBonus).toBeCloseTo(0.096)
    expect(second.report).toMatchObject({ fresh: 0, cached: 2 })
    expect(api).toHaveBeenCalledTimes(2)
    const edited = await rankByEmbedding([catalog[0], { ...catalog[1], text: '새 서기' }], q, true, signal())
    expect(edited.report).toMatchObject({ fresh: 1, cached: 1 })
    expect(api.mock.calls[2][1].body.input).toEqual(['노아\n새 서기'])
    db.hypaModel = 'voyageContext3'
    expect((await rankByEmbedding(catalog, q, true, signal())).report.fresh).toBe(0)
})

it('weights multilingual full names and individual aliases once per message, without overriding cosine similarity', async () => {
    const title = '야가 마사미치 (Masamichi Yaga/夜蛾 正道)'
    const items = [{ ...catalog[0], title }]
    for (const text of ['야가 마사미치가', 'MASAMICHI YAGA', '夜蛾 正道は', '야가 마사미치, 야가, Yaga']) {
        const { rows } = await rankByEmbedding(items, embeddingQueries([user(text)], {}), true, signal())
        expect(rows[0].aliasBonus).toBeCloseTo(0.12)
    }
    for (const text of ['야가가', '마사미치를', 'Masamichi', 'Yaga', '夜蛾', '正道']) {
        const { rows } = await rankByEmbedding(items, embeddingQueries([user(text)], {}), true, signal())
        expect(rows[0].aliasBonus).toBeCloseTo(0.06)
    }
    const q = embeddingQueries([ai('야가'), user(''), ai('夜蛾 正道'), user('(OOC: 계속)')], {})
    const { rows } = await rankByEmbedding(items, q, true, signal())
    expect(rows[0].aliasBonus).toBeCloseTo(0.12 * 0.8 + 0.06 * 0.2)
    expect(rows[0].rankScore).toBeCloseTo(rows[0].similarity + rows[0].aliasBonus)
    expect((await rankByEmbedding(items, q, false, signal())).rows[0].aliasBonus).toBe(0)
})

it('does not boost substrings, single characters, same-script descriptions or fallback keys', async () => {
    const items = ['마리 (Mari)', '히마리', '노아 (평상복)', '윤 정', '마리나', '유우카'].map((title, i) =>
        ({ id: 'l' + i, title, text: 'test', hasTitle: i !== 5 }))
    const q = embeddingQueries([user('히마리가 마리나에게 Marine 평상복 윤 유우카')], {})
    const { rows } = await rankByEmbedding(items, q, true, signal())
    expect(rows.filter(r => r.aliasBonus).map(r => r.title)).toEqual(['히마리', '마리나'])
    for (const text of ['마리가', '마리는', '마리에게', '「Mari」']) {
        const result = await rankByEmbedding(items, embeddingQueries([user(text)], {}), true, signal())
        expect(result.rows[0]).toMatchObject({ id: 'l0', aliasBonus: 0.12 })
    }
})

it('keeps Hypa on its configured context provider with a separate document cache', async () => {
    const { HypaProcessorV2 } = await import('./memory/hypamemoryv2')
    await rankByEmbedding(catalog, embeddingQueries([user('서기')], {}), true, signal())
    api.mockResolvedValueOnce({ ok: true, data: { data: [{ data: [{ embedding: [0, 1] }] }] } })
    await new HypaProcessorV2().addTexts([{ id: 'l0', content: '유우카\n회계' }])
    expect(api.mock.calls[2][1].body).toMatchObject({ model: 'voyage-context-4', inputs: [['유우카\n회계']] })
})

it('splits long documents across batches and rejects incomplete responses before caching', async () => {
    const q = embeddingQueries([user('서기')], {})
    // The test counter counts one token per character. Five documents fit 110K tokens, but exceed 110K UTF-8 bytes.
    const large = Array.from({ length: 6 }, (_, i) => ({ id: 'long' + i, title: '문서' + i, text: '가'.repeat(20000) }))
    await rankByEmbedding(large, q, true, signal())
    expect(api.mock.calls.map(([, arg]) => arg.body.input.length)).toEqual([5, 1, 1])
    api.mockResolvedValueOnce({ ok: true, data: { data: [{ index: 0, embedding: [1, 0] }] } })
    await expect(rankByEmbedding(catalog, q, true, signal())).rejects.toThrow()
    expect((await rankByEmbedding(catalog, q, true, signal())).report.fresh).toBe(2)
})

const entries = catalog.map(({ title, text }) => ({
    key: title, comment: title, content: text, alwaysActive: false, secondkey: '', selective: false, insertorder: 100, mode: 'normal' as const
}))
const options = { jev: true, mcp: true, embedding: true, threshold: 0.65 }

const pass = async (m: Message) => m.data

it('shares full request-regex output between Jev and embeddings without Lua, plugin or chat writes', async () => {
    const char = { customscript: [
        { type: 'editprocess', in: 'secret', out: '@@inject' },
        { type: 'editprocess', in: '노아', out: '노아 서기' },
        { type: 'editdisplay', in: '서기', out: 'display' }
    ] } as character
    const post = vi.fn(async (_route: string, _init: RequestInit) => Response.json({ scope: 'ok' }))
    vi.stubGlobal('fetch', post)
    const tail = '가'.repeat(5000)
    const messages = [ai('노아<status>상태</status>secret' + tail), user('(OOC: 계속)')]
    const filter = vi.fn((m: Message, i: number) => loreRequestText(char, m.data, m.role, i))
    await prepareLore(options, entries, messages, s => s, signal(), filter)
    const body = JSON.parse(String(post.mock.calls[0][1].body))
    expect(filter).toHaveBeenCalledTimes(2)
    expect(body.conversation).toEqual([{ role: 'char', text: '노아 서기' + tail }, { role: 'user', text: '(OOC: 계속)' }])
    expect(api.mock.calls[1][1].body.input).toEqual(['노아 서기' + tail])
    expect(messages[0].data).toContain('<status>상태</status>secret')
})

it('uses only the newest user turn for both providers without shifting the AI slots or mutating history', async () => {
    const post = vi.fn(async (_route: string, _init: RequestInit) => Response.json({ scope: 'ok' }))
    vi.stubGlobal('fetch', post)
    const messages = [user('old'), ai('첫 장면'), user('excluded'), ai('두 번째 장면'), user('현재 입력')]
    const filter = vi.fn(pass)
    const run = await prepareLore(options, entries, messages, s => s, signal(), filter)
    expect(filter).toHaveBeenCalledTimes(3)
    expect(JSON.parse(String(post.mock.calls[0][1].body)).conversation).toEqual([
        { role: 'char', text: '첫 장면' }, { role: 'char', text: '두 번째 장면' }, { role: 'user', text: '현재 입력' }
    ])
    expect(api.mock.calls[1][1].body.input).toEqual(['현재 입력', '두 번째 장면', '첫 장면'])
    expect(run.embedding.queries.map(q => [q.slot, q.weight])).toEqual([[1, 0.5], [2, 0.4], [4, 0.1]])
    expect(messages[2].data).toBe('excluded')
})

it('does not restore older user messages when regex removes the last input and AI speaks last', async () => {
    const post = vi.fn(async (_route: string, _init: RequestInit) => Response.json({ scope: 'ok' }))
    vi.stubGlobal('fetch', post)
    const messages = [user('old'), user('latest'), ai('답변')]
    await prepareLore({ ...options, embedding: false }, entries, messages, s => s, signal(),
        async m => m.data === 'latest' ? '' : m.data)
    expect(JSON.parse(String(post.mock.calls[0][1].body)).conversation).toEqual([{ role: 'char', text: '답변' }])
    expect(api).not.toHaveBeenCalled()
})

it('keeps the last OOC turn for Jev but never substitutes an older user input for embedding', async () => {
    const post = vi.fn(async (route: string, _init: RequestInit) => Response.json(route.endsWith('release')
        ? { searches: 1, reads: 0, calls: [{ query: '서기', total: 1 }] }
        : { scores: { l1: 0.8 }, scope: 'private-scope' }))
    vi.stubGlobal('fetch', post)
    const messages = [user('old'), ai('서기'), user('(OOC: 이어줘)')]
    const run = await prepareLore(options, entries, messages, s => s, signal(), pass)
    expect(JSON.parse(String(post.mock.calls[0][1].body))).toMatchObject({
        embeddingOrder: ['l1', 'l0'], conversation: [{ text: '서기' }, { text: '(OOC: 이어줘)' }]
    })
    expect(api.mock.calls[1][1].body.input).toEqual(['서기'])
    await finishLore('chat', run)
    const stats = get(recentLore).get('chat')
    expect(stats).toMatchObject({ evaluated: 1, searches: 1, calls: [{ query: '서기', total: 1 }] })
    expect(JSON.stringify(stats)).not.toMatch(/private-scope|OOC|회계/)
})

it('falls back on provider failure or empty queries, and skips embeddings with MCP alone', async () => {
    const post = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ scope: 'ok' }))
    vi.stubGlobal('fetch', post)
    api.mockRejectedValueOnce(new Error('failure'))
    expect((await prepareLore(options, entries, [ai('서기')], s => s, signal(), pass)).fallback).toBe('임베딩 실패')
    expect((await prepareLore(options, entries, [user('(OOC: test)')], s => s, signal(), pass)).fallback).toBeTruthy()
    const filter = vi.fn(pass)
    await prepareLore({ ...options, jev: false }, entries, [ai('test')], s => s, signal(), filter)
    expect(filter).not.toHaveBeenCalled()
    expect(api).toHaveBeenCalledOnce()
    expect(post).toHaveBeenCalledTimes(3)
    for (const [, init] of post.mock.calls) expect(JSON.parse(String(init.body))).not.toHaveProperty('embeddingOrder')
})

it('does not start Jev when generation is cancelled during embedding', async () => {
    const abort = new AbortController()
    vi.stubGlobal('fetch', vi.fn())
    api.mockImplementationOnce(async (_url, request) => {
        abort.abort()
        expect(request.abortSignal.aborted).toBe(true)
        throw new Error('cancelled')
    })
    const run = await prepareLore(options, entries, [ai('서기')], s => s, abort.signal, pass)
    expect(run).toEqual({})
    expect(api.mock.calls[0][1].abortSignal.aborted).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
})
