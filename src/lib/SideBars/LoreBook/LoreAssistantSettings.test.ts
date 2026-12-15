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
