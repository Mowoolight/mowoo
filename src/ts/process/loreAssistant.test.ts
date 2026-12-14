import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { loreBook } from '../storage/database.svelte'
import { eligibleLore, loreConversation, type LoreRun } from './loreAssistant'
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

it('never sends disabled or reset history to Jev', () => {
    expect(loreConversation([
        { role: 'char', data: 'old' }, { role: 'user', data: 'reset', disabled: 'allBefore' },
        { role: 'char', data: 'hidden', disabled: true }, { role: 'user', data: 'visible' }
    ])).toEqual([{ role: 'user', text: 'visible' }])
})

it('does not call Jev in the original keyword mode', async () => {
    vi.stubGlobal('fetch', vi.fn())
    const { actives } = await loadLoreBookV3Prompt()
    expect(actives.map(item => item.source).sort()).toEqual(['고정', '유우카'])
    expect(fetch).not.toHaveBeenCalled()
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
