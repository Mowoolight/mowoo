<script lang="ts">
    import { judgeName, loreResultRows, type LoreSort, type Stats } from 'src/ts/process/loreAssistant'

    let { stats }: { stats: Stats } = $props()
    let judge = $derived(judgeName(stats))
    let filter = $state('')
    let sort = $state<LoreSort>('rank')
    let limit = $state(20)
    let selected = $derived(new Set(stats.selectedIds))
    let carried = $derived(new Set(stats.carriedIds))
    let titles = $derived(new Map(stats.rows?.map(item => [item.id, item.title]) ?? []))
    let rows = $derived(loreResultRows(stats, filter, sort))
    let list = $state<HTMLDivElement>()
    function resetList() {
        limit = 20
        if (list) list.scrollTop = 0
    }
    function carryLabel(id: string) {
        const age = stats.carryAges?.[id] ?? 1
        return (age === 1 ? '직전 턴 유지' : age + '턴 전 유지') + ' (' + age + '/' + (stats.carryTurns ?? 1) + ')'
    }
    function reason(id: string) {
        if (carried.has(id)) return carryLabel(id)
        if (stats.budgetExcluded?.includes(id)) return '토큰 예산 초과'
        if (!stats.scores) return '평가 안 됨'
        if (stats.scores[id] === undefined) return '평가 한도 제외'
        if (selected.has(id)) return '선별'
        if (stats.scores[id] < stats.threshold) return '기준 미달'
        return '기존 조건 제외'
    }
</script>

<details class="mt-2 border-t border-darkborderc pt-2">
    <summary class="cursor-pointer font-semibold">상세 로그</summary>
    <div class="mt-2 flex flex-col gap-2 break-words text-textcolor2">
        {#if stats.vertex}
            <div>판단 모델 · Vertex AI / gemini-decision-2</div>
        {:else if stats.openRouterModel}
            <div class="break-all">판단 모델 · {stats.openRouterModel}</div>
        {/if}
        {#if stats.embedding}
            <div>{stats.embedding.model} · 캐시 {stats.embedding.cached}개 · 신규 {stats.embedding.fresh}개</div>
            <div>적용 가중치 · 최신순<br/>
                {#each stats.embedding.queries as q}
                    <span class="mr-2 inline-block">#{q.slot} {q.role === 'user' ? '유저' : 'AI'} {(q.weight * 100).toFixed(1)}%</span>
                {/each}
            </div>
        {/if}
        {#if stats.jevTokens}
            {@const usage = stats.jevTokens}
            {#if stats.jevMessages !== undefined}
                <div>{judge} 대화 · 최근 {stats.jevMessages}개{#if stats.jevSkipped}{' '}(토큰 한도로 이전 {stats.jevSkipped}개 제외){/if}</div>
            {/if}
            <div>{judge} 입력 · 목표 {usage.target.toLocaleString('ko-KR')}토큰<br/>
                예상 {usage.estimated.toLocaleString('ko-KR')} · 실제 {usage.actual?.toLocaleString('ko-KR') ?? '미확인'}
                {#if usage.retried}<br/>입력 한도 초과로 후보를 줄여 1회 재시도{/if}
            </div>
        {/if}
        {#if stats.prepareMs !== undefined}
            <div>
                {#if stats.embeddingMs !== undefined}임베딩 {stats.embeddingMs}ms · {/if}
                {#if stats.jevMs !== undefined}{judge} {stats.jevMs}ms · {/if}
                준비 합계 {stats.prepareMs + (stats.embeddingMs ?? 0)}ms
            </div>
        {/if}
        {#if stats.searches !== undefined}
            <div class="font-semibold text-textcolor">MCP 조회 기록 · 최근 50회</div>
            {#each stats.calls ?? [] as call}
                {#if 'query' in call}
                    <p>검색 · {call.query || '전체 목록'} ({call.total}건)</p>
                {:else}
                    <p>읽기 · {call.ids.map(id => titles.get(id) ?? id).join(', ') || '일치 항목 없음'}</p>
                {/if}
            {:else}
                <p>조회 기록 없음</p>
            {/each}
        {/if}
        {#if stats.threshold === undefined && carried.size}
            {#each [...carried] as id}
                <div>{carryLabel(id)} · {titles.get(id) ?? id}</div>
            {/each}
        {/if}
        {#if stats.threshold !== undefined && stats.rows?.length}
            <div class="font-semibold text-textcolor">후보별 결과 · {judge} 기준 {stats.threshold.toFixed(2)}</div>
            {#if stats.embedding}
                <label class="flex items-center gap-2">정렬
                    <select class="min-w-0 flex-1 rounded border border-darkborderc bg-darkbg p-2 text-textcolor"
                        value={sort} onchange={e => { sort = e.currentTarget.value as LoreSort; resetList() }}>
                        <option value="rank">사전 선별 순 (가산점 포함)</option>
                        <option value="jev" disabled={!stats.scores}>{judge} 점수 높은 순</option>
                        <option value="embedding">임베딩 점수 높은 순</option>
                    </select>
                </label>
            {/if}
            <input class="w-full rounded border border-darkborderc bg-transparent p-2 text-textcolor" type="search"
                placeholder="제목 또는 ID로 찾기" aria-label="후보 검색" bind:value={filter} oninput={resetList} />
            <div bind:this={list} class="max-h-80 overflow-y-auto" style="overflow-wrap:anywhere">
                {#each rows.slice(0, limit) as row (row.id)}
                    <div class="border-b border-darkborderc py-2 tabular-nums">
                        <div class="flex flex-wrap justify-between gap-1">
                            <span class="text-textcolor">{row.title} · {row.id}</span>
                            <strong class:text-green-400={selected.has(row.id)} class:text-sky-400={carried.has(row.id)}>{reason(row.id)}</strong>
                        </div>
                        {#if row.similarity !== undefined}임베딩 {row.similarity.toFixed(3)} · {/if}
                        {judge} {stats.scores?.[row.id]?.toFixed(3) ?? '—'}
                        {#if row.aliasBonus > 0}
                            <div>별칭 +{row.aliasBonus.toFixed(3)} · 사전 선별 {row.rankScore.toFixed(3)}</div>
                        {/if}
                        {#if row.similarities}
                            <div class="text-xs">
                                {#each row.similarities as score, i}
                                    <span class="mr-1 inline-block">#{stats.embedding.queries[i].slot} {score.toFixed(3)}</span>
                                {/each}
                            </div>
                        {/if}
                    </div>
                {:else}
                    <p>일치하는 후보가 없습니다.</p>
                {/each}
                {#if rows.length > limit}
                    <button class="w-full cursor-pointer py-2 text-textcolor" type="button" onclick={() => limit += 20}>더 보기 ({limit}/{rows.length})</button>
                {/if}
            </div>
        {/if}
    </div>
</details>
