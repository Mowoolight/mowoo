<script lang="ts">
    import { DBState, selectedCharID } from 'src/ts/stores.svelte'
    import { carryDuration, freeDecider, judgeName, loreSettings, recentLore, type LoreOptions, type LoreStatus } from 'src/ts/process/loreAssistant'
    import Check from '../../UI/GUI/CheckInput.svelte'
    import { defaultWeights, embeddingWeights } from 'src/ts/process/loreEmbedding'
    import LoreRunDetails from './LoreRunDetails.svelte'

    let { chaId }: { chaId: string } = $props()
    let char = $derived(DBState.db.characters[$selectedCharID])
    let last = $derived($recentLore.get(char?.chats?.[char.chatPage]?.id))
    let options: LoreOptions = $derived(DBState.db.loreAssistants?.[chaId] ?? { jev: false, mcp: false, threshold: 0.65 })
    let weights = $derived(embeddingWeights(options))
    let router = $derived(options.decisionProvider === 'openrouter')
    let vertex = $derived(options.decisionProvider === 'vertex')
    let model = $derived(options.openRouterModel ?? freeDecider)
    let modelInput = $state('')
    let modelError = $state('')
    let status = $state<LoreStatus>()
    let busy = $state(false)
    let key = $state('')
    let openRouterKey = $state('')
    let vertexJson = $state('')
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

    function applyModel() {
        const id = modelInput.trim()
        if (id.length > 160 || !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?::[a-z0-9_-]+)?$/i.test(id)) {
            modelError = '제공자/모델 형식의 Decisions 모델 ID를 입력하세요.'
            return
        }
        if (!id.endsWith(':free') && !confirm(id + ' 사용 시 크레딧이 차감될 수 있습니다. 적용할까요?')) return
        update({ openRouterModel: id })
        modelInput = modelError = ''
    }

    async function loadAccount(input: HTMLInputElement) {
        const file = input.files?.[0]
        input.value = ''
        if (!file) return
        vertexJson = ''
        if (file.size > 16384) {
            message = '16KB 이하의 서비스 계정 JSON 파일을 선택하세요.'
            return
        }
        try {
            const contents = await file.text()
            if (opened) vertexJson = contents.trim()
        } catch {
            message = '서비스 계정 파일을 읽을 수 없어요.'
        }
    }

    async function configure(change: Parameters<typeof loreSettings>[0] = {}) {
        if (busy) return
        busy = true
        message = ''
        try {
            status = await loreSettings(change)
            if (change.key !== undefined) {
                key = ''
                message = status.hasKey ? 'Jev 키를 저장했어요.' : 'Jev 키를 삭제했어요.'
            }
            if (change.openRouterKey !== undefined) {
                openRouterKey = ''
                message = status.hasOpenRouterKey ? 'OpenRouter 키를 저장했어요.' : 'OpenRouter 키를 삭제했어요.'
            }
            if (change.vertexServiceAccount !== undefined) {
                vertexJson = ''
                message = status.vertexProject ? 'Vertex 서비스 계정을 저장했어요.' : 'Vertex 서비스 계정을 삭제했어요.'
            }
            if (status.token) token = status.token
        } catch (error) {
            message = change.vertexServiceAccount && error instanceof Error && error.message === 'HTTP 400'
                ? '올바른 Google Cloud 서비스 계정 키 JSON인지 확인하세요.'
                : '서버 설정을 확인하지 못했어요. 로그인과 서버 버전을 확인하세요.'
        } finally {
            busy = false
        }
    }
</script>

<details class="mt-4 rounded-md border border-darkborderc p-3 text-sm text-textcolor"
    ontoggle={e => {
        opened = e.currentTarget.open
        if (opened && !status) void configure()
        if (!opened) { token = key = openRouterKey = vertexJson = modelInput = modelError = '' }
    }}>
    <summary class="cursor-pointer font-semibold">로어북 선별 · {vertex ? 'Gemini Decision 2' : router ? 'OpenRouter' : 'Jev'} / Yumi {options.jev || options.mcp ? ' · ON' : ''}</summary>
    <div class="mt-3 flex flex-col gap-3">
        <p class="text-textcolor2">이 봇의 모든 채팅에 적용합니다. 둘 다 끄면 기존 키워드 방식을 사용합니다.</p>
        {#if last}
            <div class="rounded border border-darkborderc p-2">
                최근 실행 · 후보 {last.candidates}개
                {#if last.evaluated !== undefined}
                    <br/>{judgeName(last)} 평가 {last.evaluated}개 · 선별 {last.selected ?? 0}개
                {/if}
                {#if last.carriedIds}
                    <br/>이전 로어 유지 {last.carriedIds.length}개 · 최대 {last.carryTurns ?? 1}턴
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
        <Check check={options.jev} onChange={jev => update({ jev })} name="모델로 관련성 판단" />
        <p class="text-textcolor2">최근 8개 메시지 중 AI 응답과 마지막 유저 입력, 일반 로어 후보의 본문을 {vertex ? 'Google Cloud Vertex AI' : router ? 'OpenRouter와 선택한 모델 제공자' : 'TypeSafe AI'}에 보냅니다. API 비용이 발생할 수 있습니다. 상시·조건부 항목은 기존 규칙을 따릅니다.</p>
        {#if options.jev}
            <label>판단 제공자
                <select class="mt-1 w-full rounded border border-darkborderc bg-darkbg p-2"
                    value={options.decisionProvider ?? 'jev'}
                    onchange={e => update({ decisionProvider: e.currentTarget.value as LoreOptions['decisionProvider'] })}>
                    <option value="jev">TypeSafe · Jev</option>
                    <option value="openrouter">OpenRouter Decisions</option>
                    <option value="vertex">Vertex AI · Gemini Decision 2</option>
                </select>
            </label>
            {#if vertex}
                <p class="text-textcolor2">gemini-decision-2 · global · 입력 목표 60,000토큰<br/>
                    Google Cloud 프로젝트에 과금됩니다. 판단 실패 시 키워드 방식으로 진행합니다.</p>
                {#if status && status.vertexProject === undefined}
                    <p>Vertex AI를 사용하려면 Node 서버도 업데이트하세요.</p>
                {:else if status && !status.vertexProject}
                    <p>아래 서버 공통 연결 설정에 서비스 계정 JSON을 등록하세요.</p>
                {/if}
            {:else if router}
                <div class="flex flex-col gap-2 rounded border border-darkborderc p-3">
                    <div class="break-all">사용 모델 · {model}</div>
                    {#if status && !status.hasOpenRouterKey}
                        <p>아래 서버 공통 연결 설정에 OpenRouter 키를 저장하세요.</p>
                    {/if}
                    <label>다른 Decisions 모델 ID
                        <input class="mt-1 w-full rounded border border-darkborderc bg-transparent p-2"
                            placeholder="예: perplexity/pplx-decider-v1.2" autocomplete="off" spellcheck="false"
                            bind:value={modelInput} oninput={() => modelError = ''} maxlength="160" />
                    </label>
                    <div class="flex flex-wrap gap-2">
                        <button type="button" disabled={!modelInput.trim()} onclick={applyModel}>모델 적용</button>
                        <button type="button" disabled={model === freeDecider} onclick={() => {
                            update({ openRouterModel: freeDecider })
                            modelInput = modelError = ''
                        }}>Decider 1.3 무료로 복원</button>
                    </div>
                    {#if modelError}<p role="alert">{modelError}</p>{/if}
                    <p class="text-textcolor2">noul을 지원하는 판단 모델만 사용하세요. 실패하면 유료 모델로 전환하지 않고 키워드 방식으로 진행합니다.</p>
                    <label>판단 입력 예산
                        <select class="mt-1 w-full rounded border border-darkborderc bg-darkbg p-2"
                            value={String(options.openRouterBudget ?? 60000)}
                            onchange={e => update({ openRouterBudget: e.currentTarget.value === '28000' ? 28000 : 60000 })}>
                            <option value="60000">60,000 토큰 (기본)</option>
                            <option value="28000">28,000 토큰 (32K 모델용)</option>
                        </select>
                    </label>
                </div>
            {/if}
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
                        <p class="text-textcolor2">제목에서 이름과 다른 문자로 쓴 괄호 속 표기를 찾습니다. 전체 이름 +0.12, 개별 이름 +0.06 중 메시지별 최고점에 해당 가중치를 곱합니다. 판단 모델 점수는 바뀌지 않습니다.</p>
                    {/if}
                </div>
            {/if}
        {/if}
        <Check check={options.mcp} onChange={mcp => update({ mcp })} name="Yumi 추가 조회 (MCP)" />
        <p class="text-textcolor2">본문 모델이 현재 응답에 필요한 일반 로어를 검색하고 읽습니다. Yumi에서 도구를 지원하는 모델을 선택하세요.</p>
        {#if options.jev || options.mcp}
            <label>로어 유지 기간
                <select class="mt-1 w-full rounded border border-darkborderc bg-darkbg p-2"
                    aria-label="로어 유지 기간" value={String(carryDuration(options))}
                    onchange={e => update({ carryTurns: Number(e.currentTarget.value) as LoreOptions['carryTurns'] })}>
                    <option value="0">OFF</option>
                    <option value="1">1턴</option>
                    <option value="2">2턴</option>
                    <option value="3">3턴</option>
                </select>
            </label>
            <p class="text-textcolor2">이번 턴 선별 후 남은 예산에 이전 로어를 최신순으로 넣습니다. 다시 선별되거나 MCP가 본문을 읽으면 유지 기간이 갱신됩니다.</p>
        {/if}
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
            {#if status.hasOpenRouterKey !== undefined}
                <label>OpenRouter API Key · {status.hasOpenRouterKey ? '저장됨' : '미등록'}
                    <input class="mt-1 w-full rounded border border-darkborderc bg-transparent p-2" type="password"
                        autocomplete="off" placeholder="OpenRouter 키 입력 또는 교체" bind:value={openRouterKey} />
                </label>
                <div class="flex gap-2">
                    <button type="button" disabled={busy || !openRouterKey.trim()}
                        onclick={() => configure({ openRouterKey: openRouterKey.trim() })}>OpenRouter 키 저장</button>
                    {#if status.hasOpenRouterKey}
                        <button type="button" disabled={busy} onclick={() => {
                            if (confirm('모든 봇이 사용하는 OpenRouter 키를 삭제할까요?')) void configure({ openRouterKey: '' })
                        }}>키 삭제</button>
                    {/if}
                </div>
            {:else if router}
                <p>OpenRouter를 사용하려면 Node 서버도 업데이트하세요.</p>
            {/if}
            {#if status.vertexProject !== undefined && (vertex || status.vertexProject)}
                <div class="flex flex-col gap-2 rounded border border-darkborderc p-3">
                    <div class="break-all">Vertex AI · {status.vertexProject ?? '미등록'}</div>
                    <p class="text-textcolor2">Vertex AI API를 켠 프로젝트의 서비스 계정 키를 선택하거나 붙여넣으세요. 비공개 키가 이 서버의 저장 폴더에 평문으로 저장됩니다.</p>
                    <input type="file" accept=".json,application/json" class="w-full" aria-label="서비스 계정 JSON 파일"
                        disabled={busy} onchange={e => loadAccount(e.currentTarget)} />
                    <input type="password" class="w-full rounded border border-darkborderc bg-transparent p-2"
                        aria-label="Vertex 서비스 계정 JSON" placeholder="또는 JSON 전체 붙여넣기"
                        autocomplete="off" disabled={busy} bind:value={vertexJson} />
                    <div class="flex flex-wrap gap-2">
                        <button type="button" disabled={busy || !vertexJson.trim()} onclick={() => {
                            if (!status.vertexProject || confirm('모든 봇이 사용하는 Vertex 서비스 계정을 교체할까요?'))
                                void configure({ vertexServiceAccount: vertexJson.trim() })
                        }}>Vertex 계정 저장</button>
                        {#if status.vertexProject}
                            <button type="button" disabled={busy} onclick={() => {
                                if (confirm('모든 봇이 사용하는 Vertex 서비스 계정을 서버에서 삭제할까요?'))
                                    void configure({ vertexServiceAccount: '' })
                            }}>계정 삭제</button>
                        {/if}
                    </div>
                </div>
            {/if}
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
