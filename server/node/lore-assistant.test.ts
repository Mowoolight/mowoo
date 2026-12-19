import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { createRequire } from 'node:module'
import { generateKeyPairSync, verify } from 'node:crypto'

const require = createRequire(import.meta.url)
const { registerLore, buildJudgment } = require('./lore-assistant.cjs')
const express = require('express')
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const account = {
    type: 'service_account', project_id: 'test-project', client_email: 'lore@test-project.iam.gserviceaccount.com',
    private_key: rsa.privateKey.export({ format: 'pem', type: 'pkcs8' }), private_key_id: 'test-id'
}
const entries = [{ id: 'l1', title: '노아', keys: '밀레니엄', text: '세미나의 서기' }]
const conversation = [{ role: 'user', text: '세미나실에 들어간다' }]
const answered = (body: string, input_tokens: number) => Response.json({
    usage: { input_tokens },
    answers: Object.fromEntries(Object.keys(JSON.parse(body).questions).map(id => [id, { type: 'noul', noul: 0.9 }]))
})

describe('Lore MCP and Jev', () => {
    let dir: string
    let server: Server
    let base: string
    let token: string
    const upstream = vi.fn()
    const api = async (route: string, body: unknown) => {
        const res = await fetch(base + '/api/lore/' + route, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'risu-auth': 'test' },
            body: JSON.stringify(body)
        })
        expect(res.ok).toBe(true)
        return res.status === 204 ? null : res.json()
    }
    const mcp = (body: unknown, headers: Record<string, string> = {}) => fetch(base + '/mcp/lorebook', {
        method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + token, ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', ...body as object })
    })
    const call = async (name: string, args: object) => {
        const res = await mcp({ id: 1, method: 'tools/call', params: { name, arguments: args } })
        const data = await res.json()
        return data.result?.isError || data.error ? null : JSON.parse(data.result.content[0].text)
    }
    beforeEach(async () => {
        upstream.mockReset()
        dir = mkdtempSync(join(tmpdir(), 'lore-mcp-'))
        const app = express()
        app.use(express.json({ limit: '10mb' }))
        registerLore(app, { saveDir: dir, fetchImpl: upstream, auth: (req: any, res: any) => {
            if (req.get('risu-auth') === 'test') return true
            res.sendStatus(401)
            return false
        } })
        await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve) })
        base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
        token = (await api('settings', { rotate: true, key: 'mock-key' })).token
    })
    afterEach(() => {
        server.close()
        rmSync(dir, { recursive: true, force: true })
    })
    it('requires separate credentials and publishes exactly two read-only tools', async () => {
        expect((await fetch(base + '/api/lore/settings', { method: 'POST' })).status).toBe(401)
        expect(await api('settings', {})).toEqual({ hasKey: true, hasOpenRouterKey: false, vertexProject: null, hasToken: true, port: expect.any(Number) })
        expect((await mcp({}, { authorization: 'Bearer wrong' })).status).toBe(401)
        expect((await mcp({}, { origin: 'https://example.org' })).status).toBe(403)
        const init = await (await mcp({ method: 'initialize', id: 1 })).json()
        expect(init.result.protocolVersion).toBe('2025-06-18')
        expect((await mcp({ method: 'notifications/initialized' })).status).toBe(202)
        const list = await (await mcp({ method: 'tools/list', id: 2 })).json()
        expect(list.result.tools.map((t: any) => t.name)).toEqual(['knowledge_search', 'knowledge_read'])
        await api('settings', { rotate: true })
        expect((await mcp({ method: 'ping', id: 3 })).status).toBe(401)
    })
    it('keeps both keys private and separate and sends one Decisions request for all eligible questions', async () => {
        const openRouterModel = 'perplexity/pplx-decider-v1.3:free'
        const router = { openRouterModel, entries: [...entries, { ...entries[0], id: 'l2' }], conversation }
        expect((await api('prepare', router)).warning).toBe('NO_OPENROUTER_KEY')
        expect(upstream).not.toHaveBeenCalled()
        const saved = await api('settings', { openRouterKey: 'test-or-key' })
        expect(saved).toEqual({ hasKey: true, hasOpenRouterKey: true, vertexProject: null, hasToken: true, port: expect.any(Number) })
        upstream.mockImplementation(async (_url, init) => answered(init.body, 712))
        const result = await api('prepare', router)
        expect(result).toMatchObject({ scores: { l1: 0.9, l2: 0.9 }, jevTokens: { target: 60000, actual: 712 } })
        expect(upstream).toHaveBeenCalledOnce()
        const [url, init] = upstream.mock.calls[0]
        expect(url).toBe('https://openrouter.ai/api/v1/decisions')
        expect(init.headers.Authorization).toBe('Bearer test-or-key')
        expect(init.redirect).toBe('error')
        expect(JSON.parse(init.body)).toMatchObject({
            model: openRouterModel, state: { conversation, roleplay: { focus: expect.any(String) } },
            questions: { l1: { type: 'noul', instructions: { entry: entries[0] } }, l2: { type: 'noul' } }
        })
        expect(init.body).not.toContain('test-or-key')
        expect(JSON.stringify(result)).not.toContain('test-or-key')
        expect((await api('settings', { openRouterKey: '' })).hasOpenRouterKey).toBe(false)
        await api('prepare', { jev: true, entries, conversation })
        expect(upstream.mock.calls[1][1].headers.Authorization).toBe('Bearer mock-key')
        expect((await api('prepare', router)).warning).toBe('NO_OPENROUTER_KEY')
        expect(upstream).toHaveBeenCalledTimes(2)
    })
    it('uses a signed Google assertion and batches Vertex questions, scoring probability not confidence', async () => {
        const data = { vertex: true, conversation, entries: [...entries, { ...entries[0], id: 'l2' }] }
        expect((await api('prepare', data)).warning).toBe('NO_VERTEX_ACCOUNT')
        expect(upstream).not.toHaveBeenCalled()
        const status = await api('settings', { vertexServiceAccount: JSON.stringify(account) })
        expect(status).toEqual({ vertexProject: 'test-project', hasKey: true, hasOpenRouterKey: false, hasToken: true, port: expect.any(Number) })
        upstream.mockResolvedValueOnce(Response.json({ access_token: 'google-token', expires_in: 3600 }))
            .mockImplementation(async () => Response.json({
                answers: { l1: { type: 'noul', noul: 0.05, confidence: 0.95 }, l2: { type: 'noul', noul: 0.83, confidence: 0.83 } },
                usage: { total_input_tokens: 456 }
            }))
        const result = await api('prepare', data)
        expect(result).toMatchObject({ scores: { l1: 0.05, l2: 0.83 }, jevTokens: { target: 60000, actual: 456 } })
        const [authUrl, auth] = upstream.mock.calls[0]
        expect(authUrl).toBe('https://oauth2.googleapis.com/token')
        expect(auth.redirect).toBe('error')
        const [header, claims, signature] = new URLSearchParams(auth.body).get('assertion')!.split('.')
        expect(verify('RSA-SHA256', Buffer.from(header + '.' + claims), rsa.publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
        expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
            iss: account.client_email, aud: authUrl, scope: 'https://www.googleapis.com/auth/cloud-platform'
        })
        const [url, init] = upstream.mock.calls[1]
        expect(url).toBe('https://aiplatform.googleapis.com/v1beta1/projects/test-project/locations/global/decisions')
        expect(init.headers.Authorization).toBe('Bearer google-token')
        expect(init.redirect).toBe('error')
        const body = JSON.parse(init.body)
        expect(body.model).toBe('gemini-decision-2')
        expect(body.state).toBeUndefined()
        expect(JSON.parse(body.input)).toMatchObject({ conversation })
        expect(body.questions).toMatchObject({
            l1: { type: 'noul', instructions: expect.stringContaining('세미나의 서기'),
                criteria: { true_description: expect.any(String), false_description: expect.any(String) } },
            l2: { type: 'noul' }
        })
        expect(init.body).not.toContain('PRIVATE KEY')
        expect(JSON.stringify(result)).not.toContain('google-token')
        await api('prepare', data)
        expect(upstream).toHaveBeenCalledTimes(3)
        expect((await api('settings', { vertexServiceAccount: '' })).vertexProject).toBeNull()
        expect((await api('prepare', data)).warning).toBe('NO_VERTEX_ACCOUNT')
        expect(upstream).toHaveBeenCalledTimes(3)
    })
    it('rejects malformed accounts and untrusted destinations; keeps MCP available on blocked input or OAuth failure', async () => {
        for (const patch of [{ token_uri: 'https://example.org' }, { project_id: '../projects/another' }, { private_key: 'wrong' }]) {
            const res = await fetch(base + '/api/lore/settings', {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'risu-auth': 'test' },
                body: JSON.stringify({ vertexServiceAccount: JSON.stringify({ ...account, ...patch }) })
            })
            expect(res.status).toBe(400)
        }
        const data = { vertex: true, mcp: true, conversation, entries }
        await api('settings', { vertexServiceAccount: JSON.stringify(account) })
        upstream.mockResolvedValueOnce(new Response('invalid_grant', { status: 400 }))
            .mockResolvedValueOnce(Response.json({ access_token: 'test', expires_in: 3600 }))
            .mockResolvedValueOnce(Response.json({ prompt_feedback: { block_reason: 'safety' } }))
            .mockResolvedValueOnce(new Response('', { status: 429 }))
        for (const warning of ['VERTEX_AUTH_FAILED', 'VERTEX_BLOCKED', 'HTTP_429']) {
            const result = await api('prepare', data)
            expect(result.warning).toBe(warning)
            expect(result.scores).toBeUndefined()
            expect(result.scope).toBeTruthy()
            await api('release', { scope: result.scope })
        }
        expect(upstream).toHaveBeenCalledTimes(4)
    })
    it('supports custom IDs and a smaller input budget, without paid failover on 429', async () => {
        await api('settings', { openRouterKey: 'other', key: '' })
        const openRouterModel = 'liquid/d1-ultra'
        const data = { entries, conversation, mcp: true, openRouterModel, openRouterBudget: 28000 }
        upstream.mockResolvedValueOnce(new Response('limit', { status: 429 }))
        const result = await api('prepare', data)
        expect(result).toMatchObject({ warning: 'HTTP_429', jevTokens: { target: 28000 } })
        expect(result.scores).toBeUndefined()
        expect(upstream).toHaveBeenCalledOnce()
        expect(JSON.parse(upstream.mock.calls[0][1].body).model).toBe(openRouterModel)
        expect((await call('knowledge_search', { scope: result.scope, query: '노아' })).total).toBe(1)
        await api('release', { scope: result.scope })
        expect((await api('prepare', { jev: true, entries, conversation })).warning).toBe('NO_KEY')
        expect(upstream).toHaveBeenCalledOnce()
    })
    it('rejects ambiguous model choices, invalid IDs and arbitrary budgets before calling a provider', async () => {
        await api('settings', { openRouterKey: 'other' })
        for (const patch of [{ jev: true }, { vertex: true }, { openRouterModel: '' }, { openRouterModel: 'https://example.org' },
            { openRouterModel: 123 }, { openRouterBudget: 1000000 }]) {
            const res = await fetch(base + '/api/lore/prepare', {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'risu-auth': 'test' },
                body: JSON.stringify({ entries, conversation, openRouterModel: 'liquid/d1-ultra', ...patch })
            })
            expect(res.status).toBe(400)
        }
        expect(upstream).not.toHaveBeenCalled()
    })
    it('isolates simultaneous generations, supports paging and revokes finished scopes', async () => {
        const { scope } = await api('prepare', { mcp: true, entries, conversation })
        const other = await api('prepare', { mcp: true, conversation, entries: [
            { ...entries[0], title: '유우카', text: 'a'.repeat(12000) + '끝' }
        ] })
        expect(scope).not.toEqual(other.scope)
        expect(upstream).not.toHaveBeenCalled()
        expect((await call('knowledge_search', { scope, query: '세미나에서' })).items[0].title).toBe('노아')
        expect((await call('knowledge_search', { scope: other.scope, query: '세미나' })).total).toBe(0)
        expect((await call('knowledge_read', { scope, ids: ['l1'] })).items[0].text).toBe('세미나의 서기')
        expect(await call('knowledge_read', { ids: ['l1'] })).toBeNull()
        expect(await call('knowledge_write', { scope })).toBeNull()
        expect(await api('release', { scope })).toEqual({
            searches: 1, reads: 1, calls: [{ query: '세미나에서', total: 1 }, { ids: ['l1'] }]
        })
        expect(await call('knowledge_read', { scope, ids: ['l1'] })).toBeNull()
        const args = { scope: other.scope, ids: ['l1'] }
        const first = await call('knowledge_read', args)
        expect(first.items[0].nextOffset).toBe(12000)
        expect((await call('knowledge_read', { ...args, offset: 12000 })).items[0].text).toBe('끝')
        await api('release', { scope: other.scope })
    })
    it('keeps actual MCP reads beyond the call log, ignoring duplicate, unknown and empty reads', async () => {
        const { scope } = await api('prepare', { mcp: true, conversation, entries: [
            ...entries, { ...entries[0], id: 'l2' }
        ] })
        await call('knowledge_read', { scope, ids: ['l1', 'missing', 'l1'] })
        await call('knowledge_read', { scope, ids: ['l2'], offset: 999 })
        for (let i = 0; i < 50; i++) await call('knowledge_search', { scope, query: '노아' })
        const result = await api('release', { scope, includeReads: true })
        expect(result.calls).toHaveLength(50)
        expect(result.readIds).toEqual(['l1'])
    })
    it('finds lore without literal keys by title or body and reads it by id', async () => {
        const { scope } = await api('prepare', { mcp: true, entries: [{ ...entries[0], keys: '' }], conversation })
        for (const query of ['노아', '서기']) {
            const { items } = await call('knowledge_search', { scope, query })
            expect(items).toEqual([{ id: 'l1', title: '노아', keys: '' }])
        }
        expect((await call('knowledge_read', { scope, ids: ['l1'] })).items[0].text).toBe('세미나의 서기')
        await api('release', { scope })
    })
    it('accepts full messages beyond the old character caps and keeps the eight-message limit', async () => {
        const prepare = (lengths: number[]) => fetch(base + '/api/lore/prepare', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'risu-auth': 'test' },
            body: JSON.stringify({ jev: true, entries, conversation: lengths.map(n => ({ role: 'char', text: '가'.repeat(n) })) })
        })
        upstream.mockImplementation(async (_url, init) => answered(init.body, 12000))
        expect((await prepare([7100, 8000, 3803, 1, 1, 1, 1, 1])).status).toBe(200)
        const sent = JSON.parse(upstream.mock.calls[0][1].body).state.conversation
        expect(sent.map((m: { text: string }) => m.text.length)).toEqual([7100, 8000, 3803, 1, 1, 1, 1, 1])
        expect((await prepare(Array(9).fill(1))).status).toBe(400)
        expect(upstream).toHaveBeenCalledOnce()
    })
    it('drops only complete older messages when no question fits and never truncates the latest', async () => {
        const latest = { role: 'user', text: '노아'.repeat(4000) }
        const old = { role: 'char', text: '가'.repeat(22000) }
        upstream.mockImplementation(async (_url, init) => answered(init.body, 8500))
        const data = await api('prepare', { jev: true, entries, conversation: [old, latest] })
        expect(data).toMatchObject({ jevMessages: 1, jevSkipped: 1 })
        expect(JSON.parse(upstream.mock.calls[0][1].body).state.conversation).toEqual([latest])
        const oversized = await api('prepare', { jev: true, entries, conversation: [{ role: 'user', text: '가'.repeat(32000) }] })
        expect(oversized.warning).toBe('BUDGET')
        expect(upstream).toHaveBeenCalledOnce()
    })
    it('sends one shared state and returns only validated Jev probabilities', async () => {
        upstream.mockResolvedValue(new Response(JSON.stringify({ answers: { l1: { type: 'noul', noul: 0.91 } } })))
        const data = await api('prepare', { jev: true, entries, conversation })
        expect(data).toEqual({ scores: { l1: 0.91 }, jevMs: expect.any(Number),
            jevMessages: 1, jevSkipped: 0, jevTokens: { target: 60000, estimated: expect.any(Number) } })
        expect(upstream).toHaveBeenCalledOnce()
        const [url, init] = upstream.mock.calls[0]
        expect(url).toBe('https://api.typesafe.ai/v1/systemone')
        expect(init.headers.Authorization).toBe('Bearer mock-key')
        expect(JSON.parse(init.body)).toMatchObject({
            model: 'jev-preview', state: { conversation },
            questions: { l1: { type: 'noul', instructions: { entry: entries[0] } } }
        })
    })
    it('frames OOC continuations around the scene and judges each entry against both criteria', () => {
        const scene = [
            { role: 'char', text: '세미나의 서기가 노트를 펼쳤다. 그녀가 조용히 입을 열었다.' },
            { role: 'user', text: '(OOC: 계속)' }
        ]
        const lore = [...entries, { id: 'l2', title: '도서관', keys: '', text: '서기가 지난주에 방문한 곳' }]
        const { state, questions } = buildJudgment(lore, scene)
        expect(state.conversation).toEqual(scene)
        expect(state.roleplay.focus).toContain('preceding story')
        expect(state.roleplay.references).toContain('pronouns')
        for (const entry of lore) {
            expect(questions[entry.id]).toMatchObject({
                type: 'noul',
                instructions: { question: expect.stringContaining('next passage'), entry },
                criteria: { true: expect.stringContaining('directly implied'), false: expect.stringContaining('passing mention') }
            })
        }
    })
    it('keeps unjudged entries searchable on failure without retrying', async () => {
        upstream.mockResolvedValue(new Response('too many', { status: 429 }))
        const data = await api('prepare', { jev: true, mcp: true, entries, conversation })
        expect(data.warning).toBe('HTTP_429')
        expect(data.scores).toBeUndefined()
        expect(upstream).toHaveBeenCalledOnce()
        expect((await call('knowledge_search', { scope: data.scope, query: '' })).total).toBe(1)
        await api('release', { scope: data.scope })
        upstream.mockResolvedValue(new Response(JSON.stringify({ answers: { l1: { type: 'noul', noul: 8 } } })))
        expect(await api('prepare', { jev: true, entries, conversation })).toMatchObject({ warning: 'BAD_RESULT' })
    })
    it('uses semantic ordering for the Jev budget without limiting MCP or changing the conversation', async () => {
        const many = Array.from({ length: 130 }, (_, i) => ({ id: 'l' + i, title: '노아', keys: '', text: 'x'.repeat(2000) }))
        many[129].title = '서기'
        upstream.mockImplementation(async (_url, init) => {
            const { questions, state } = JSON.parse(init.body)
            expect(state.conversation).toEqual(conversation)
            return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id => [id, { type: 'noul', noul: 0.8 }])) })
        })
        const result = await api('prepare', { jev: true, mcp: true, entries: many, conversation,
            embeddingOrder: many.map(entry => entry.id).reverse() })
        expect(result.scores.l129).toBe(0.8)
        expect(result.scores.l0).toBeUndefined()
        expect((await call('knowledge_search', { scope: result.scope, query: '노아' })).total).toBe(129)
        expect((await call('knowledge_read', { scope: result.scope, ids: ['l0'] })).items[0].title).toBe('노아')
        await api('release', { scope: result.scope })
    })
    it('fits more than 128 short entries and counts the shared state in each question budget', () => {
        const short = Array.from({ length: 233 }, (_, i) => ({ ...entries[0], id: 'l' + i }))
        expect(Object.keys(buildJudgment(short, conversation).questions)).toHaveLength(233)
        const long = { ...entries[0], id: 'l234', text: '한'.repeat(26000) }
        expect(buildJudgment([long], conversation).questions.l234).toBeDefined()
        expect(buildJudgment([long], [{ role: 'user', text: '가'.repeat(3000) }]).questions).toEqual({})
    })
    it('targets 60k across mixed text and adjusts the next request from actual usage', async () => {
        const many = Array.from({ length: 233 }, (_, i) => ({ ...entries[0], id: 'l' + i, text: '선생님 hello '.repeat(100) }))
        upstream.mockImplementation(async (_url, init) => answered(init.body, 63000))
        const request = { jev: true, entries: many, conversation }
        const first = await api('prepare', request)
        expect(first.jevTokens.actual).toBe(63000)
        expect(first.jevTokens.estimated).toBeGreaterThan(59000)
        expect(first.jevTokens.estimated).toBeLessThanOrEqual(60000)
        const next = await api('prepare', request)
        expect(Object.keys(next.scores).length).toBeLessThan(Object.keys(first.scores).length)
        expect(next.jevTokens.estimated).toBeLessThanOrEqual(60000)
        expect(upstream).toHaveBeenCalledTimes(2)
    })
    it('shrinks once on an explicit token rejection and leaves the full catalog in MCP', async () => {
        const many = Array.from({ length: 6 }, (_, i) => ({ ...entries[0], id: 'l' + i }))
        upstream.mockResolvedValueOnce(Response.json({ error: { code: 'max_tokens_exceeded' } }, { status: 400 }))
            .mockImplementationOnce(async (_url, init) => answered(init.body, 500))
        const data = await api('prepare', { jev: true, mcp: true, entries: many, conversation,
            embeddingOrder: many.map(e => e.id).reverse() })
        expect(Object.keys(data.scores)).toEqual(['l5', 'l4', 'l3'])
        expect(data.jevTokens).toMatchObject({ retried: true, actual: 500 })
        expect(upstream).toHaveBeenCalledTimes(2)
        expect((await call('knowledge_search', { scope: data.scope, query: '' })).total).toBe(6)
        await api('release', { scope: data.scope })
    })
    it('does not retry ordinary 400s or a second token rejection', async () => {
        const request = { jev: true, entries: [entries[0], { ...entries[0], id: 'l2' }], conversation }
        upstream.mockResolvedValueOnce(new Response('invalid input', { status: 400 }))
        expect((await api('prepare', request)).warning).toBe('HTTP_400')
        expect(upstream).toHaveBeenCalledOnce()
        upstream.mockImplementation(async () => Response.json({ code: 'max_tokens_exceeded' }, { status: 400 }))
        expect((await api('prepare', request)).warning).toBe('MAX_TOKENS')
        expect(upstream).toHaveBeenCalledTimes(3)
    })
    it('bounds large catalogs and prioritizes matches, excluding oversized questions', () => {
        const many = Array.from({ length: 200 }, (_, i) => ({ id: 'l' + i, title: 'Other', keys: '', text: 'x'.repeat(1400) }))
        const body = buildJudgment([...many, { ...entries[0], id: 'l500' }, { ...entries[0], id: 'l501', text: '가'.repeat(33000) }], [{ role: 'user', text: '노아' }])
        expect(body.questions.l500).toBeDefined()
        expect(body.questions.l501).toBeUndefined()
        expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(60000)
        expect(Object.keys(body.questions).length).toBeLessThan(200)
    })
})
