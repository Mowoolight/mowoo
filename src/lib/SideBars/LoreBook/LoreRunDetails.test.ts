import { expect, it } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import LoreRunDetails from './LoreRunDetails.svelte'

it.each([undefined, 'perplexity/pplx-decider-v1.3:free'])('sorts by judgment or raw cosine for %s without mutating preselection order', async (openRouterModel) => {
    const target = document.createElement('div')
    const rows = [
        { id: 'l1', title: '노아', similarity: 0.7, aliasBonus: 0.12, rankScore: 0.82 },
        { id: 'l2', title: '리오', similarity: 0.8, aliasBonus: 0, rankScore: 0.8 },
        { id: 'l3', title: '마리', similarity: 0.6, aliasBonus: 0, rankScore: 0.6 }
    ]
    const details = mount(LoreRunDetails, { target, props: { stats: {
        candidates: 3, threshold: 0.65, scores: { l1: 0, l3: 0.9 }, rows, openRouterModel,
        embedding: { model: 'voyage-4-large', cached: 3, fresh: 0, queries: [] }
    } } })
    try {
        await tick()
        const select = target.querySelector('select')
        expect(select.textContent).toContain(openRouterModel ? 'OpenRouter 점수' : 'Jev 점수')
        if (openRouterModel) expect(target.textContent).toContain(openRouterModel)
        const change = async (value: string) => {
            select.value = value
            select.dispatchEvent(new Event('change', { bubbles: true }))
            await tick()
            return target.textContent.match(/l[123]/g)
        }
        expect(target.textContent).toContain('별칭 +0.120 · 사전 선별 0.820')
        expect(await change('jev')).toEqual(['l3', 'l1', 'l2'])
        expect(await change('embedding')).toEqual(['l2', 'l1', 'l3'])
        expect(await change('rank')).toEqual(['l1', 'l2', 'l3'])
        expect(rows.map(r => r.id)).toEqual(['l1', 'l2', 'l3'])
    } finally {
        await unmount(details)
    }
})

it('distinguishes exclusions and filters the detailed Vertex log by title', async () => {
    const target = document.createElement('div')
    const details = mount(LoreRunDetails, { target, props: { stats: {
        vertex: true, candidates: 4, threshold: 0.65, selectedIds: ['l1'], budgetExcluded: ['l2'], carriedIds: ['l3'],
        carryTurns: 2, carryAges: { l3: 1 }, jevMessages: 6, jevSkipped: 2,
        jevTokens: { target: 60000, estimated: 39210, actual: 38111, retried: true },
        scores: { l1: 0.98, l2: 0.74, l3: 0.03 },
        rows: ['노아', '세미나', '유우카', '리오'].map((title, i) => ({ id: 'l' + (i + 1), title })),
        searches: 1, reads: 1, calls: [{ query: '서기', total: 1 }, { ids: ['l1'] }]
    } } })
    try {
        await tick()
        expect(target.textContent).toContain('Vertex AI / gemini-decision-2')
        expect(target.textContent).toContain('Gemini Decision 2 기준 0.65')
        expect(target.textContent).toContain('읽기 · 노아')
        expect(target.textContent).toContain('목표 60,000토큰')
        expect(target.textContent).toContain('최근 6개 (토큰 한도로 이전 2개 제외)')
        expect(target.textContent).toContain('예상 39,210 · 실제 38,111')
        expect(target.textContent).toContain('1회 재시도')
        expect(target.textContent).toContain('토큰 예산 초과')
        expect(target.textContent).toContain('직전 턴 유지 (1/2)')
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
