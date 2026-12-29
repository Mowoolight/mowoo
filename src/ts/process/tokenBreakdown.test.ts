import { describe, it, expect, vi } from 'vitest';

vi.mock('../tokenizer', () => ({
    // one token per character keeps the expected splits easy to read
    tokenize: vi.fn(async (text: string) => text.length),
}));

import { getPromptTokenReport, getPromptTokenBreakdown, matchSourcesAfterEdit } from './tokenBreakdown';
import { tokenize } from '../tokenizer';

const sum = (breakdown: Record<string, number>) => Object.values(breakdown).reduce((a, b) => a + b, 0);

describe('getPromptTokenBreakdown', () => {
    it('uses the active preset tokenizer for merged blocks while preserving the input total', async () => {
        const countText = vi.fn(async (text: string) => text === 'A' ? 9 : 1)
        const result = await getPromptTokenBreakdown([
            [{ source: 'lorebook', content: 'A' }, { source: 'memory', content: 'BBBB' }],
        ], [20], countText)
        expect(result).toEqual({ lorebook: 18, memory: 2 })
        expect(countText).toHaveBeenCalledTimes(2)
    })

    it('assigns single-source messages their full count without re-tokenizing', async () => {
        vi.mocked(tokenize).mockClear();
        const result = await getPromptTokenBreakdown([
            [{ source: 'prompt', content: 'main' }],
            [{ source: 'chat', content: 'hello' }],
            [{ source: 'lorebook', content: 'a' }, { source: 'lorebook', content: 'b' }],
        ], [10, 20, 30]);
        expect(result).toEqual({ prompt: 10, chat: 20, lorebook: 30 });
        expect(tokenize).not.toHaveBeenCalled();
    });

    it('splits merged mixed-source messages by part size and keeps the total', async () => {
        const result = await getPromptTokenBreakdown([
            [{ source: 'prompt', content: 'aaa' }, { source: 'description', content: 'b' }],
        ], [10]);
        expect(result).toEqual({ prompt: 8, description: 2 });
        expect(sum(result)).toBe(10);
    });

    it('ignores surrounding whitespace when weighting parts', async () => {
        const result = await getPromptTokenBreakdown([
            [{ source: 'description', content: ' '.repeat(1000) + 'a' }, { source: 'prompt', content: 'aaa' }],
        ], [4]);
        expect(result).toEqual({ description: 1, prompt: 3 });
    });

    it('omits removed messages and zero entries', async () => {
        const result = await getPromptTokenBreakdown([
            [{ source: 'memory', content: 'old' }],
            [{ source: 'chat', content: 'new' }],
        ], [0, 5]);
        expect(result).toEqual({ chat: 5 });
        expect('memory' in result).toBe(false);
    });

    it('falls back to other when a message has no recorded parts', async () => {
        const result = await getPromptTokenBreakdown([
            [{ source: 'prompt', content: 'main' }],
        ], [3, 7]);
        expect(result).toEqual({ prompt: 3, other: 7 });
    });

    it('keeps the total equal to the input counts for uneven splits', async () => {
        const counts = [7, 13, 1, 100];
        const result = await getPromptTokenBreakdown(counts.map(() => [
            { source: 'prompt', content: 'aa' },
            { source: 'lorebook', content: 'aaa' },
            { source: 'persona', content: 'aaaa' },
        ]), counts);
        expect(sum(result)).toBe(121);
    });
});

describe('matchSourcesAfterEdit', () => {
    const before = [
        { role: 'system', content: 'main' },
        { role: 'system', content: 'lore' },
        { role: 'user', content: 'hi' },
    ];
    const sources = [
        [{ source: 'prompt' as const, content: 'main' }],
        [{ source: 'lorebook' as const, content: 'lore' }],
        [{ source: 'chat' as const, content: 'hi' }],
    ];
    const sourceNames = (result: ReturnType<typeof matchSourcesAfterEdit>) => result.map((parts) => parts.map((part) => part.source));

    it('keeps sources when a message is inserted at the front', () => {
        const result = matchSourcesAfterEdit(before, sources, [{ role: 'system', content: 'injected' }, ...before]);
        expect(sourceNames(result)).toEqual([['script'], ['prompt'], ['lorebook'], ['chat']]);
    });

    it('follows removed and reordered messages', () => {
        const result = matchSourcesAfterEdit(before, sources, [before[2], before[0]]);
        expect(sourceNames(result)).toEqual([['chat'], ['prompt']]);
    });

    it('tracks wrapped messages after reordering', () => {
        const result = matchSourcesAfterEdit(before, sources, [
            { role: 'system', content: 'lore!' },
            { role: 'system', content: 'main!' },
            before[2],
        ]);
        expect(sourceNames(result)).toEqual([['lorebook', 'script'], ['prompt', 'script'], ['chat']]);
    });

    it('matches duplicated content once per original message', () => {
        const result = matchSourcesAfterEdit([before[2]], [sources[2]], [before[2], before[2]]);
        expect(sourceNames(result)).toEqual([['chat'], ['script']]);
    });

    it('keeps original blocks and accounts for wrapper tags only once', async () => {
        const messages = [{role: 'system', content: 'abcd\n\n한국어'}]
        const result = matchSourcesAfterEdit(messages, [[
            {source: 'memory', content: 'abcd'}, {source: 'lorebook', content: '한국어'}
        ]], [{role: 'system', content: '<x>abcd\n\n한국어</x>'}])
        const report = await getPromptTokenReport(result, [14], ['system'])
        expect(report.tokenBreakdown).toEqual({memory: 4, lorebook: 3, script: 7})
        expect(report.tokenDetails).toEqual([{message: 1, role: 'system', source: 'script', reason: 'edited', tokens: 7}])
    })

    it('keeps chat text through an internal edit and a deletion', async () => {
        const original = '오늘은 학교에 가는 날입니다.'
        const msg = {role: 'user', content: original}
        for (const text of [original.replace('학교', '우리 학교'), original.replace('학교에 ', '')]) {
            const parts = matchSourcesAfterEdit([msg], [[{source: 'chat', content: original}]], [{...msg, content: text}])
            const { tokenBreakdown } = await getPromptTokenReport(parts, [100], ['user'])
            expect(tokenBreakdown.chat).toBeGreaterThan(70)
            expect(!!tokenBreakdown.script).toBe(text.includes('우리'))
            expect(sum(tokenBreakdown)).toBe(100)
        }
    })

    it('separates new messages from untraceable replacements, with no prompt text in metadata', async () => {
        const replaced = matchSourcesAfterEdit(before, sources, [before[0], before[1], {role:'user', content:'비밀'}])
        const report = await getPromptTokenReport(replaced, [0, 10, 15], ['system','system','user'])
        expect(report.tokenDetails).toEqual([{message: 2, role: 'user', source: 'other', reason: 'unmatched', tokens: 15}])
        expect(report.tokenBreakdown).toEqual({lorebook: 10, other: 15})
        const inserted = matchSourcesAfterEdit([], [], [before[0]])
        expect((await getPromptTokenReport(inserted, [12], ['system'])).tokenDetails[0].reason).toBe('inserted')
    })

    it('preserves a long chat with multiple small edits', async () => {
        const text = '유우카와 노아의 대화입니다. '.repeat(1000)
        const parts = matchSourcesAfterEdit([{role:'user', content:text.trim()}], [[{source:'chat',content:text}]],
            [{role:'user', content:'<tag>' + text.trim().replace('노아', '노아님') + '</tag>'}])
        const report = await getPromptTokenReport(parts, [45644], ['user'])
        expect(report.tokenBreakdown.chat).toBeGreaterThan(45000)
        expect(sum(report.tokenBreakdown)).toBe(45644)
        expect(report.tokenDetails[0].tokens).toBe(report.tokenBreakdown.script)
    })

    it('keeps ambiguous rewrites in Other and excludes deleted messages from details', async () => {
        const result = matchSourcesAfterEdit(before, sources, [{role: 'system', content: 'completely new'}])
        expect(sourceNames(result)).toEqual([['other']])
        expect(await getPromptTokenReport(result, [0], ['system'])).toEqual({tokenBreakdown: {}})
    })

    it('keeps a large untouched span during a replacement and accounts for only the new text', async () => {
        const prefix = '한국어'.repeat(1000)
        const msg = {role: 'user', content: prefix + 'old'}
        const result = matchSourcesAfterEdit([msg], [[{source:'chat', content: msg.content}]],
            [{role:'user', content:prefix + '추가'.repeat(100)}])
        expect(await getPromptTokenBreakdown(result, [3200])).toEqual({chat: 3000, script: 200})
    })
});
