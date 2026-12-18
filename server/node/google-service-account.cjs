'use strict'

const { sign } = require('node:crypto')
const GOOGLE_OAUTH_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'

// Both the preset bridge and lore selection use the same fixed OAuth audience.
function signAssertion(account, scope = CLOUD_SCOPE) {
    const now = Math.floor(Date.now() / 1000)
    const header = { alg: 'RS256', typ: 'JWT' }
    if (typeof account.private_key_id === 'string' && account.private_key_id) header.kid = account.private_key_id
    const claims = { iss: account.client_email, scope, aud: GOOGLE_OAUTH_TOKEN_URI, iat: now, exp: now + 3600 }
    const input = [header, claims].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.')
    return input + '.' + sign('RSA-SHA256', Buffer.from(input), account.private_key).toString('base64url')
}

function exchangeAssertion(assertion, fetchImpl = fetch, signal) {
    return fetchImpl(GOOGLE_OAUTH_TOKEN_URI, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion
        }).toString()
    })
}

module.exports = { GOOGLE_OAUTH_TOKEN_URI, signAssertion, exchangeAssertion }
