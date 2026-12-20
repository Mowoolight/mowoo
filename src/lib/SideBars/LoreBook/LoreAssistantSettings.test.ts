import { expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { freeDecider, type LoreOptions } from 'src/ts/process/loreAssistant'
import LoreAssistantSettings from './LoreAssistantSettings.svelte'

const { db } = vi.hoisted(() => ({
    db: {
        characters: [{ chatPage: 0, chats: [{ id: 'chat' }] }],
        loreAssistants: { bot: { jev: true, mcp: true, threshold: 0.65 } as LoreOptions }
    }
}))

vi.mock('src/ts/stores.svelte', () => ({
    DBState: { db },
    selectedCharID: { subscribe: (run: (id: number) => void) => { run(0); return () => {} } }
}))
vi.mock('src/ts/globalApi.svelte', () => ({ forageStorage: { createAuth: async () => 'app-auth' } }))

it('preserves the legacy toggle and persists a per-bot retention period including OFF', async () => {
    const target = document.createElement('div')
    const before = db.loreAssistants.bot
    db.loreAssistants.bot = { ...before, carryOneTurn: true }
    const settings = mount(LoreAssistantSettings, { target, props: { chaId: 'bot' } })
    try {
        await tick()
        const duration = target.querySelector<HTMLSelectElement>('select[aria-label="로어 유지 기간"]')
        expect(duration.value).toBe('1')
        expect(Array.from(duration.options, option => option.text)).toEqual(['OFF', '1턴', '2턴', '3턴'])
        for (const turns of [2, 3, 0]) {
            duration.value = String(turns)
            duration.dispatchEvent(new Event('change', { bubbles: true }))
            await tick()
            expect(db.loreAssistants.bot.carryTurns).toBe(turns)
        }
    } finally {
        await unmount(settings)
        db.loreAssistants.bot = before
    }
})

it('saves Vertex credentials only through server settings and clears the input', async () => {
    const target = document.createElement('div')
    const before = db.loreAssistants.bot
    db.loreAssistants.bot = { ...before, decisionProvider: 'vertex' }
    const api = vi.fn().mockResolvedValueOnce(Response.json({ vertexProject: null, port: 6001 }))
        .mockResolvedValueOnce(Response.json({ vertexProject: 'test-project', port: 6001 }))
    vi.stubGlobal('fetch', api)
    const settings = mount(LoreAssistantSettings, { target, props: { chaId: 'bot' } })
    try {
        const details = target.querySelector('details')
        details.open = true
        details.dispatchEvent(new Event('toggle'))
        await vi.waitFor(() => expect(target.textContent).toContain('Vertex 계정 저장'))
        expect(target.querySelector('select').value).toBe('vertex')
        const input = target.querySelector<HTMLInputElement>('input[aria-label="Vertex 서비스 계정 JSON"]')
        input.value = '{"private_key":"test-secret"}'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await tick()
        Array.from(target.querySelectorAll('button')).find(b => b.textContent.includes('Vertex 계정 저장')).click()
        await vi.waitFor(() => expect(target.textContent).toContain('test-project'))
        expect(input.value).toBe('')
        expect(api.mock.calls[1][0]).toBe('/api/lore/settings')
        expect(JSON.parse(api.mock.calls[1][1].body).vertexServiceAccount).toContain('test-secret')
        expect(JSON.stringify(db)).not.toContain('test-secret')
    } finally {
        await unmount(settings)
        db.loreAssistants.bot = before
        vi.unstubAllGlobals()
    }
})

it('keeps old bots on Jev and requires explicit confirmation to switch the free Decider to a paid model', async () => {
    const target = document.createElement('div')
    const render = () => mount(LoreAssistantSettings, { target, props: { chaId: 'bot' } })
    let settings = render()
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    vi.stubGlobal('confirm', confirm)
    try {
        await tick()
        const provider = target.querySelector('select')
        expect(provider.value).toBe('jev')
        provider.value = 'openrouter'
        provider.dispatchEvent(new Event('change', { bubbles: true }))
        await tick()
        expect(db.loreAssistants.bot).toMatchObject({ decisionProvider: 'openrouter', mcp: true })
        // Remount from the saved options; the test DB is a plain object.
        await unmount(settings)
        settings = render()
        await tick()
        expect(target.textContent).toContain(freeDecider)
        const input = target.querySelector<HTMLInputElement>('input[placeholder*="perplexity"]')
        const apply = Array.from(target.querySelectorAll('button')).find(b => b.textContent.includes('모델 적용'))
        input.value = 'liquid/d1-ultra'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await tick()
        apply.click()
        expect(confirm).toHaveBeenCalledOnce()
        expect(db.loreAssistants.bot.openRouterModel).toBeUndefined()
        apply.click()
        expect(db.loreAssistants.bot.openRouterModel).toBe('liquid/d1-ultra')
    } finally {
        await unmount(settings)
        vi.unstubAllGlobals()
    }
})
