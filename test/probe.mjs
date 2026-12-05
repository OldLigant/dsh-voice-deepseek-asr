/**
 * Manual end-to-end probe for the DeepSeek ASR provider.
 *
 * Reads the running profile's credentials without printing them, builds the
 * provider through the real `apply()`, and sends a local WAV recording to the
 * DeepSeek endpoint. Run with `node test/probe.mjs [file.wav]`.
 */
import fs from 'node:fs'
import { apply } from '../index.js'

const credentials = fs.readFileSync(`${process.env.HOME}/.dsh/.credentials.yaml`, 'utf8')

function readToken() {
  const start = credentials.indexOf('deepseek-account-platform/default:')
  if (start < 0) return undefined
  const match = credentials.slice(start).match(/\n\s+token:\s*['"]?([^'"\s]+)/)
  return match?.[1]
}

function readRef(name) {
  const match = credentials.match(new RegExp(`\\n  ${name}:\\s*['"]?([^'"\\n]+)`))
  return match?.[1]
}

function makeProvider({ token, apiKey }) {
  let provider
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    get(name) {
      if (name === 'deepseekAccount' && token !== undefined) {
        return { resolveToken: async () => token, rejectToken: async () => {} }
      }
      if (name === 'credentials') {
        return { resolve: async (ref) => (ref === 'DEEPSEEK_API_KEY' && apiKey !== undefined ? { value: apiKey } : undefined) }
      }
      return undefined
    },
    speechToText: { register(p) { provider = p; return async () => {} } },
  }
  apply(ctx)
  return provider
}

function silence(seconds) {
  const rate = 16_000
  const bytes = rate * seconds * 2
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + bytes, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(bytes, 40)
  return Buffer.concat([header, Buffer.alloc(bytes)])
}

const signal = new AbortController().signal
const file = process.argv[2]
const audio = file === undefined ? silence(1) : fs.readFileSync(file)
const token = readToken()
const apiKey = readRef('DEEPSEEK_API_KEY')

console.info('credential sources:', { account: token !== undefined, apiKey: apiKey !== undefined })

const viaAccount = makeProvider({ token })
const accountResult = await viaAccount.transcribe({ audio, language: 'auto' }, signal)
console.info('account ->', { text: accountResult.text, audioSeconds: accountResult.audioSeconds, inferenceSeconds: Number(accountResult.inferenceSeconds.toFixed(2)) })

if (apiKey !== undefined) {
  const viaKey = makeProvider({ apiKey })
  const keyResult = await viaKey.transcribe({ audio, language: 'auto' }, signal)
  console.info('api-key ->', { text: keyResult.text, audioSeconds: keyResult.audioSeconds })
}

const rejected = makeProvider({ token: 'not-a-real-token' })
try {
  await rejected.transcribe({ audio, language: 'auto' }, signal)
  console.error('bad token unexpectedly succeeded')
} catch (error) {
  console.info('bad token ->', error.message)
}

try {
  await viaAccount.transcribe({ audio: Buffer.from('not a wav'), language: 'auto' }, signal)
  console.error('invalid audio unexpectedly succeeded')
} catch (error) {
  console.info('invalid audio ->', error.message)
}
