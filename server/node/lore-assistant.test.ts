import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { registerLore, buildJudgment } = require('./lore-assistant.cjs')
const express = require('express')
const entries = [{ id: 'l1', title: '노아', keys: '밀레니엄', text: '세미나의 서기' }]
const conversation = [{ role: 'user', text: '세미나실에 들어간다' }]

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
        expect(await api('settings', {})).toEqual({ hasKey: true, hasToken: true, port: expect.any(Number) })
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
        expect(await api('release', { scope })).toEqual({ searches: 1, reads: 1 })
        expect(await call('knowledge_read', { scope, ids: ['l1'] })).toBeNull()
        const args = { scope: other.scope, ids: ['l1'] }
        const first = await call('knowledge_read', args)
        expect(first.items[0].nextOffset).toBe(12000)
        expect((await call('knowledge_read', { ...args, offset: 12000 })).items[0].text).toBe('끝')
        await api('release', { scope: other.scope })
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
    it('sends one shared state and returns only validated Jev probabilities', async () => {
        upstream.mockResolvedValue(new Response(JSON.stringify({ answers: { l1: { type: 'noul', noul: 0.91 } } })))
        const data = await api('prepare', { jev: true, entries, conversation })
        expect(data).toEqual({ scores: { l1: 0.91 } })
        expect(upstream).toHaveBeenCalledOnce()
        const [url, init] = upstream.mock.calls[0]
        expect(url).toBe('https://api.typesafe.ai/v1/systemone')
        expect(init.headers.Authorization).toBe('Bearer mock-key')
        expect(JSON.parse(init.body)).toMatchObject({
            model: 'jev-latest', state: { conversation },
            questions: { l1: { type: 'noul', instructions: { entry: entries[0] } } }
        })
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
        expect(await api('prepare', { jev: true, entries, conversation })).toEqual({ warning: 'BAD_RESULT' })
    })
    it('bounds large catalogs and prioritizes matches, excluding oversized questions', () => {
        const many = Array.from({ length: 200 }, (_, i) => ({ id: 'l' + i, title: 'Other', keys: '', text: 'x'.repeat(900) }))
        const body = buildJudgment([...many, { ...entries[0], id: 'l500' }, { ...entries[0], id: 'l501', text: '가'.repeat(12000) }], [{ role: 'user', text: '노아' }])
        expect(body.questions.l500).toBeDefined()
        expect(body.questions.l501).toBeUndefined()
        expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(64000)
    })
})
