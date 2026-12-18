import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { loreBook } from '../storage/database.svelte'
import { eligibleLore, recentLoreMessages, type LoreRun } from './loreAssistant'
import { loadLoreBookV3Prompt } from './lorebook.svelte'

const { char, moduleLore } = vi.hoisted(() => ({
    char: {
        chatPage: 0,
        globalLore: [] as loreBook[],
        chats: [{ message: [{ role: 'user', data: '유우카' }], localLore: [] as loreBook[] }],
        loreSettings: { tokenBudget: 2, scanDepth: 5 }
    },
    moduleLore: [] as loreBook[]
}))

vi.mock('../stores.svelte', () => ({
    DBState: { db: { characters: [char] } },
    selectedCharID: { subscribe: (run: (id: number) => void) => { run(0); return () => {} } }
}))
vi.mock('../parser/chatVar.svelte', () => ({}))
vi.mock('../storage/database.svelte', () => ({}))
vi.mock('../parser/parser.svelte', () => ({ risuChatParser: (s: string) => s }))
vi.mock('../tokenizer', () => ({ tokenize: async () => 1 }))
vi.mock('../alert', () => ({}))
vi.mock('../../lang', () => ({}))
vi.mock('../util', () => ({}))
vi.mock('../globalApi.svelte', () => ({ forageStorage: { createAuth: async () => 'app-auth' } }))
vi.mock('./modules', () => ({ getModuleLorebooks: () => moduleLore }))
vi.mock('./scripts', () => ({ loreRequestText: async (_char: unknown, data: string) => data }))

const book = (key: string, flags: Partial<loreBook> = {}): loreBook => ({
    key, comment: key, insertorder: 100, mode: 'normal', alwaysActive: false,
    secondkey: '', selective: false, content: key + ' 설정', ...flags
})
const assist = (run: LoreRun) => ({
    run, options: { jev: true, mcp: true, threshold: 0.65 }, signal: new AbortController().signal
})

beforeEach(() => {
    vi.stubGlobal('safeStructuredClone', structuredClone)
    char.globalLore = [book('고정', { alwaysActive: true }), book('유우카')]
    char.chats[0].localLore = [book('노아')]
    moduleLore.splice(0, moduleLore.length, book('세미나'))
})
afterEach(() => { vi.unstubAllGlobals() })

it('never sends disabled or reset history to Jev and preserves request regex indices', async () => {
    const result = await recentLoreMessages([
        { role: 'char', data: 'old' }, { role: 'user', data: 'reset', disabled: 'allBefore' },
        { role: 'char', data: 'comment', isComment: true },
        { role: 'char', data: 'hidden', disabled: true }, { role: 'user', data: 'visible' }
    ], async (m, index) => index + ':' + m.data, new AbortController().signal)
    expect(result).toEqual([{ role: 'user', data: '1:visible' }])
})

it('keeps the latest eight eligible messages in chronological order for Jev', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({ role: 'char' as const, data: String(i) }))
    const result = await recentLoreMessages([...messages, { role: 'char', data: 'skip', isComment: true }],
        async m => m.data, new AbortController().signal)
    expect(result.map(m => m.data)).toEqual(['2', '3', '4', '5', '6', '7', '8', '9'])
})

it('keeps full messages without the former per-message and aggregate character caps', async () => {
    const data = '시작' + '가'.repeat(7000)
    const result = await recentLoreMessages([{ role: 'char', data }, { role: 'user', data }],
        async m => m.data, new AbortController().signal)
    expect(result.map(m => m.data)).toEqual([data, data])
})

it('does not call Jev in the original keyword mode', async () => {
    vi.stubGlobal('fetch', vi.fn())
    const { actives } = await loadLoreBookV3Prompt()
    expect(actives.map(item => item.source).sort()).toEqual(['고정', '유우카'])
    expect(fetch).not.toHaveBeenCalled()
})

it('only requests the selected OpenRouter model and keeps the shared relevance threshold and MCP behavior', async () => {
    const api = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
        scores: { l1: 0.1, l2: 0.65, l3: 0.64 }, scope: 'scope'
    }))
    vi.stubGlobal('fetch', api)
    const run: LoreRun = {}
    const base = assist(run)
    const options = { ...base.options, decisionProvider: 'openrouter' as const }
    const { actives } = await loadLoreBookV3Prompt({ ...base, options })
    expect(actives.map(item => item.source).sort()).toEqual(['고정', '노아'])
    expect(run.openRouterModel).toBe('perplexity/pplx-decider-v1.3:free')
    const request = (i: number) => JSON.parse(String(api.mock.calls[i][1].body))
    expect(request(0)).toMatchObject({ jev: false, openRouterModel: run.openRouterModel, mcp: true })
    const custom = { ...options, openRouterModel: 'liquid/d1-ultra', openRouterBudget: 28000 as const }
    await loadLoreBookV3Prompt({ ...assist({}), options: custom })
    expect(request(1)).toMatchObject({ jev: false, openRouterModel: 'liquid/d1-ultra', openRouterBudget: 28000 })
    await loadLoreBookV3Prompt({ ...assist({}), options: { ...custom, jev: false } })
    expect(request(2)).not.toHaveProperty('openRouterModel')
    expect(request(2).conversation).toEqual([])
})

it('routes Vertex exclusively even with a saved OpenRouter model and handles older servers', async () => {
    const api = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ scope: 'scope' }))
    vi.stubGlobal('fetch', api)
    const run: LoreRun = {}
    const base = assist(run)
    const options = { ...base.options, decisionProvider: 'vertex' as const, openRouterModel: 'liquid/d1-ultra' }
    await loadLoreBookV3Prompt({ ...base, options })
    const body = JSON.parse(String(api.mock.calls[0][1].body))
    expect(body).toMatchObject({ jev: false, vertex: true, mcp: true })
    expect(body).not.toHaveProperty('openRouterModel')
    expect(run).toMatchObject({ vertex: true, warning: 'VERTEX_UNAVAILABLE', scope: 'scope' })
    await loadLoreBookV3Prompt({ ...assist({}), options: { ...options, jev: false } })
    expect(JSON.parse(String(api.mock.calls[1][1].body))).toMatchObject({ vertex: false, jev: false, conversation: [] })
})

it('respects mandatory entries, ranks ordinary lore by relevance and keeps the shared token budget', async () => {
    const run: LoreRun = {}
    const api = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
        scores: { l1: 0.1, l2: 0.97, l3: 0.7 }, scope: 'this-generation'
    }))
    vi.stubGlobal('fetch', api)
    const { actives } = await loadLoreBookV3Prompt(assist(run))
    expect(actives.map(item => item.source).sort()).toEqual(['고정', '노아'])
    expect(run.scope).toBe('this-generation')
    expect(run.selectedIds).toEqual(['l2'])
    expect(run.budgetExcluded).toEqual(['l3'])
    expect(JSON.parse(String(api.mock.calls[0][1].body)).entries.map((e: any) => e.title))
        .toEqual(['유우카', '노아', '세미나'])
})

it('judges regex lore by title and content without exposing patterns as keys or fallback titles', async () => {
    const noa = book('/노아/,/Noa/i', { useRegex: true, comment: '노아', content: '세미나의 서기' })
    char.chats[0].localLore = [noa]
    moduleLore[0] = book('/유우카/', { useRegex: true, comment: '', content: '회계 담당' })
    const api = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
        scores: { l1: 0.1, l2: 0.95, l3: 0.2 }, scope: 'this-generation'
    }))
    vi.stubGlobal('fetch', api)
    const { actives } = await loadLoreBookV3Prompt(assist({}))
    expect(actives.map(item => item.source).sort()).toEqual(['고정', '노아'])
    expect(JSON.parse(String(api.mock.calls[0][1].body)).entries).toEqual([
        { id: 'l1', title: '유우카', keys: '유우카', text: '유우카 설정' },
        { id: 'l2', title: '노아', keys: '', text: '세미나의 서기' },
        { id: 'l3', title: 'lorebook 3', keys: '', text: '회계 담당' }
    ])
    expect(noa.key).toBe('/노아/,/Noa/i')
})

it('keeps regex triggers active in keyword mode, with MCP alone and on Jev failure', async () => {
    char.globalLore[1] = book('/^유우카$/', { useRegex: true, comment: '회계', content: '회계 담당' })
    const mcpOnly = assist({})
    mcpOnly.options.jev = false
    vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(Response.json({ scope: 'mcp-only' }))
        .mockResolvedValueOnce(Response.json({ scope: 'fallback', warning: 'HTTP_429' })))
    for (const options of [undefined, mcpOnly, assist({})]) {
        const { actives } = await loadLoreBookV3Prompt(options)
        expect(actives.map(item => item.source).sort()).toEqual(['고정', '회계'])
    }
    expect(fetch).toHaveBeenCalledTimes(2)
})

it('falls back to keyword matching on a rejected Jev request', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ warning: 'HTTP_429', scope: 'this-generation' }))
    const run: LoreRun = {}
    const { actives } = await loadLoreBookV3Prompt(assist(run))
    expect(actives.map(item => item.source).sort()).toEqual(['고정', '유우카'])
    expect(run.warning).toBe('HTTP_429')
})

it('keeps disabled, conditional and structural entries out of the catalog', () => {
    for (const flags of [
        { mode: 'folder' }, { mode: 'child' }, { key: '' }, { useRegex: true, selective: true, secondkey: '/other/' },
        { selective: true, secondkey: 'other' }, { content: '@@dont_activate\nsecret' }
    ] as Partial<loreBook>[]) expect(eligibleLore(book('x', flags))).toBe(false)
})
