import { expect, it } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import LoreRunDetails from './LoreRunDetails.svelte'

it('distinguishes exclusions and filters the detailed log by title', async () => {
    const target = document.createElement('div')
    const details = mount(LoreRunDetails, { target, props: { stats: {
        candidates: 4, threshold: 0.65, selectedIds: ['l1'], budgetExcluded: ['l2'],
        jevMessages: 6, jevSkipped: 2,
        jevTokens: { target: 60000, estimated: 39210, actual: 38111, retried: true },
        scores: { l1: 0.98, l2: 0.74, l3: 0.03 },
        rows: ['노아', '세미나', '유우카', '리오'].map((title, i) => ({ id: 'l' + (i + 1), title })),
        searches: 1, reads: 1, calls: [{ query: '서기', total: 1 }, { ids: ['l1'] }]
    } } })
    try {
        await tick()
        expect(target.textContent).toContain('읽기 · 노아')
        expect(target.textContent).toContain('목표 60,000토큰')
        expect(target.textContent).toContain('최근 6개 (토큰 한도로 이전 2개 제외)')
        expect(target.textContent).toContain('예상 39,210 · 실제 38,111')
        expect(target.textContent).toContain('1회 재시도')
        expect(target.textContent).toContain('토큰 예산 초과')
        expect(target.textContent).toContain('기준 미달')
        expect(target.textContent).toContain('평가 한도 제외')
        const search = target.querySelector('input')
        search.value = '노아'
        search.dispatchEvent(new Event('input', { bubbles: true }))
        await tick()
        expect(target.textContent).toContain('0.980')
        expect(target.textContent).not.toContain('세미나')
    } finally {
        await unmount(details)
    }
})
