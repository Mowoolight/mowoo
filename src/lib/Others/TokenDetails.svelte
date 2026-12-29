<script lang="ts">
    import { language } from 'src/lang'
    import type { TokenDetail } from 'src/ts/storage/database.svelte'

    let { label, tokens, source, details }: {
        label: string
        tokens: number
        source: TokenDetail['source']
        details?: TokenDetail[]
    } = $props()
    const rows = $derived((details ?? []).filter(row => row.source === source))
</script>

<details class="col-span-2 text-sm text-textcolor2 pl-4">
    <summary class="cursor-pointer hover:text-textcolor">
        {label}
        <span class="float-right">{tokens} {language.tokens}</span>
    </summary>
    <div class="mt-2 pl-3 border-l border-current/25 max-h-60 overflow-y-auto">
        {#if rows.length}
            <p class="text-xs mb-1">{language.tokenDetailHint}</p>
            {#each rows as row}
                <div class="flex justify-between gap-2 py-1">
                    <span>#{row.message} · {row.role} · {language.tokenDetailReason[row.reason]}</span>
                    <span class="shrink-0 tabular-nums">{row.tokens} {language.tokens}</span>
                </div>
            {/each}
        {:else}
            <p>{language.tokenDetailMissing}</p>
        {/if}
    </div>
</details>
