import { mount, unmount } from 'svelte'
import { expect, test } from 'vitest'
import TokenDetails from './TokenDetails.svelte'
import { language } from 'src/lang'

test('shows only the selected category, with a fallback for old replies', async () => {
    for (const legacy of [false, true]) {
        const target = document.createElement('div')
        const view = mount(TokenDetails, {target, props: {
            label: 'Other', tokens: 42, source: 'other',
            details: legacy ? undefined : [
                {message: 3, role: 'assistant', source: 'other', reason: 'unmatched', tokens: 42},
                {message: 5, role: 'system', source: 'script', reason: 'edited', tokens: 7},
            ]
        }})
        try {
            const details = target.querySelector('details')
            expect(details.open).toBe(false)
            expect(details.querySelector('summary').textContent).toContain('42')
            details.open = true
            expect(details.textContent).toContain(legacy ? language.tokenDetailMissing : '#3 · assistant')
            expect(details.textContent).not.toContain('#5')
        } finally {
            await unmount(view)
        }
    }
})
