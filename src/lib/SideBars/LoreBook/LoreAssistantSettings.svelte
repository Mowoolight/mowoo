<script lang="ts">
    import { DBState, selectedCharID } from 'src/ts/stores.svelte'
    import { loreSettings, recentLore, type LoreOptions, type LoreStatus } from 'src/ts/process/loreAssistant'
    import Check from '../../UI/GUI/CheckInput.svelte'
    import { defaultWeights, embeddingWeights } from 'src/ts/process/loreEmbedding'
    import LoreRunDetails from './LoreRunDetails.svelte'

    let { chaId }: { chaId: string } = $props()
    let char = $derived(DBState.db.characters[$selectedCharID])
    let last = $derived($recentLore.get(char?.chats?.[char.chatPage]?.id))
    let options: LoreOptions = $derived(DBState.db.loreAssistants?.[chaId] ?? { jev: false, mcp: false, threshold: 0.65 })
    let weights = $derived(embeddingWeights(options))
    let status = $state<LoreStatus>()
    let busy = $state(false)
    let key = $state('')
    let message = $state('')
    let token = $state('')
    let opened = $state(false)

    function update(change: Partial<LoreOptions>) {
        DBState.db.loreAssistants ??= {}
        DBState.db.loreAssistants[chaId] = { ...options, ...change }
    }

    function setWeight(index: number, value: number) {
        const next = [...(options.weights ?? defaultWeights)]
        next[index] = value
        update({ weights: next })
    }

    async function configure(change: { key?: string, rotate?: boolean } = {}) {
        if (busy) return
        busy = true
        message = ''
        try {
            status = await loreSettings(change)
            if (change.key !== undefined) {
                key = ''
                message = status.hasKey ? 'Jev 키를 저장했어요.' : 'Jev 키를 삭제했어요.'
            }
            if (status.token) token = status.token
        } catch {
            message = '서버 설정을 확인하지 못했어요. 로그인과 서버 버전을 확인하세요.'
        } finally {
            busy = false
        }
    }
</script>

<details class="mt-4 rounded-md border border-darkborderc p-3 text-sm text-textcolor"
    ontoggle={e => {
        opened = e.currentTarget.open
        if (opened && !status) void configure()
        if (!opened) { token = ''; key = '' }
    }}>
    <summary class="cursor-pointer font-semibold">로어북 선별 · Jev / Yumi {options.jev || options.mcp ? ' · ON' : ''}</summary>
    <div class="mt-3 flex flex-col gap-3">
        <p class="text-textcolor2">이 봇의 모든 채팅에 적용합니다. 둘 다 끄면 기존 키워드 방식을 사용합니다.</p>
        {#if last}
            <div class="rounded border border-darkborderc p-2">
                최근 실행 · 후보 {last.candidates}개
                {#if last.evaluated !== undefined}
                    <br/>Jev 평가 {last.evaluated}개 · 선별 {last.selected ?? 0}개
                {/if}
                {#if last.searches !== undefined}
                    <br/>MCP 검색 {last.searches}회 · 읽기 {last.reads}회
                {/if}
                {#if last.warning}<br/>{last.warning}{/if}
                {#if last.fallback}<br/>{last.fallback} · 단어 일치로 사전 선별{/if}
                {#key last}
                    <LoreRunDetails stats={last} />
                {/key}
            </div>
        {/if}
        <Check check={options.jev} onChange={jev => update({ jev })} name="Jev 관련성 판단" />
        <p class="text-textcolor2">최근 8개 메시지 중 AI 응답과 마지막 유저 입력만 일반 로어북 후보의 본문과 함께 TypeSafe AI로 보냅니다. API 비용이 발생할 수 있습니다. 상시·조건부 항목은 기존 규칙을 따릅니다.</p>
        {#if options.jev}
            <label>관련성 기준 {options.threshold.toFixed(2)}
                <input class="w-full" type="range" min="0" max="1" step="0.01" value={options.threshold}
                    oninput={e => update({ threshold: e.currentTarget.valueAsNumber })} />
            </label>
            <Check check={!!options.embedding} onChange={embedding => update({ embedding })} name="임베딩 사전 선별" />
            <p class="text-textcolor2">로어북은 Voyage 4 Large 고정입니다. 하이파의 Voyage API Key만 공유하며 하이파 모델은 바뀌지 않습니다. 로어 제목·본문과 검색용 메시지를 Voyage에 보내며 비용이 발생할 수 있습니다. 첫 실행 후 저장한 벡터를 재사용합니다.</p>
            {#if options.embedding}
                <div class="flex flex-col gap-3 rounded border border-darkborderc p-3">
                    {#if !DBState.db.voyageApiKey?.trim()}
                        <p>Voyage API Key가 없어 단어 일치로 선별합니다. 하이파 설정에서 키를 입력하세요.</p>
                    {/if}
                    <label>최근 메시지 {weights.length}개
                        <input class="w-full" type="range" min="1" max={defaultWeights.length} step="1" value={weights.length}
                            oninput={e => update({ messageCount: e.currentTarget.valueAsNumber })} />
                    </label>
                    <p class="text-textcolor2">최신순 상대 가중치입니다. 마지막 유저 입력보다 앞선 유저 메시지는 건너뛰고 남은 자리의 가중치 합계를 100%로 맞춥니다.</p>
                    {#each weights as weight, i}
                        <label class="flex items-center gap-2">
                            <span>#{i + 1} {i === 0 ? '최신' : i + '개 전'}</span>
                            <input class="min-w-0 flex-1" type="range" min="0" max="100" step="1" value={weight}
                                oninput={e => setWeight(i, e.currentTarget.valueAsNumber)} />
                            <span class="w-8 text-right tabular-nums">{weight}</span>
                        </label>
                    {/each}
                    {#if !weights.some(Boolean)}<p>가중치가 모두 0이면 단어 일치로 선별합니다.</p>{/if}
                    <button type="button" onclick={() => update({ weights: [...defaultWeights], messageCount: 4 })}>최근 4개 · 기본 가중치 복원</button>
                    <Check check={options.excludeOoc !== false} onChange={excludeOoc => update({ excludeOoc })} name="검색에서 (OOC: …) 제외" />
                    <Check check={options.preferTitle !== false} onChange={preferTitle => update({ preferTitle })} name="제목·별칭 가산점" />
                    {#if options.preferTitle !== false}
                        <p class="text-textcolor2">제목에서 이름과 다른 문자로 쓴 괄호 속 표기를 찾습니다. 전체 이름 +0.12, 개별 이름 +0.06 중 메시지별 최고점에 해당 가중치를 곱합니다. Jev 점수는 바뀌지 않습니다.</p>
                    {/if}
                </div>
            {/if}
        {/if}
        <Check check={options.mcp} onChange={mcp => update({ mcp })} name="Yumi 추가 조회 (MCP)" />
        <p class="text-textcolor2">본문 모델이 현재 응답에 필요한 일반 로어를 검색하고 읽습니다. Yumi에서 도구를 지원하는 모델을 선택하세요.</p>
        <div class="border-t border-darkborderc pt-3 font-semibold">서버 공통 연결 설정</div>
        {#if status}
            <label>TypeSafe API Key · {status.hasKey ? '저장됨' : '미등록'}
                <input class="mt-1 w-full rounded border border-darkborderc bg-transparent p-2" type="password"
                    autocomplete="off" placeholder="키 입력 또는 교체" bind:value={key} />
            </label>
            <div class="flex gap-2">
                <button type="button" disabled={busy || !key.trim()} onclick={() => configure({ key: key.trim() })}>키 저장</button>
                {#if status.hasKey}
                    <button type="button" disabled={busy} onclick={() => {
                        if (confirm('모든 봇이 사용하는 Jev 키를 삭제할까요?')) void configure({ key: '' })
                    }}>키 삭제</button>
                {/if}
            </div>
            <p>Yumi → 도구 → MCP 서버 추가<br/>streamable-http · Risu Fetch · Bearer</p>
            <input class="w-full rounded border border-darkborderc bg-transparent p-2" readonly aria-label="MCP URL"
                value={'http://127.0.0.1:' + status.port + '/mcp/lorebook'} onclick={e => e.currentTarget.select()} />
            <button type="button" disabled={busy} onclick={() => {
                if (!status.hasToken || confirm('기존 MCP 토큰이 만료됩니다. 모든 기기에서 새 토큰으로 교체할까요?')) void configure({ rotate: true })
            }}>{status.hasToken ? 'MCP 토큰 재발급' : 'MCP 토큰 발급'}</button>
            {#if token}
                <label>Yumi에 복사하세요. 이 창을 닫으면 다시 볼 수 없습니다.
                    <input class="mt-1 w-full rounded border border-darkborderc bg-transparent p-2" readonly value={token}
                        onclick={e => e.currentTarget.select()} />
                </label>
            {/if}
        {:else if !busy}
            <button type="button" onclick={() => configure()}>다시 연결</button>
        {/if}
        <span role="status">{busy ? '확인 중…' : message}</span>
    </div>
</details>

<style>
    button { border: 1px solid currentColor; padding: .4rem .6rem; border-radius: .4rem; cursor: pointer }
    button:disabled { opacity: .45; cursor: default }
</style>
