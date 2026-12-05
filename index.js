/**
 * DeepSeek cloud speech recognition for the experimental Voice Input bundle.
 *
 * This is a backport of the `speech-to-text-deepseek` provider that ships with
 * dsh 0.2.3-alpha.3. It registers one `cloud` recognizer with the existing
 * `speechToText` service and sends each complete recording to
 * `POST https://api.deepseek.com/v1/tools/asr`.
 *
 * Authentication reuses the credentials the running dsh already owns:
 * 1. the signed-in DeepSeek account grant (`ctx.deepseekAccount.resolveToken`),
 * 2. the `DEEPSEEK_API_KEY` credential (or its environment variable).
 *
 * The package intentionally imports nothing from dsh so it keeps working across
 * the 0.2.1 / Node 22 installation it was written for.
 *
 * @module dsh-voice-deepseek-asr
 */
import { randomUUID } from 'node:crypto'

/** Official speech recognition endpoint; the account token is only released to this origin. */
const DEFAULT_ENDPOINT = 'https://api.deepseek.com/v1/tools/asr'
/** Header carrying the signed-in account grant. */
const ACCOUNT_TOKEN_HEADER = 'x-dsh-auth-token'
/** Credential reference tried when no account grant is available. */
const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'
/** Longest response body kept; the endpoint answers with a small JSON object. */
const RESPONSE_LIMIT = 64 * 1024
/** Language hints offered to the UI; recognition itself detects the language. */
const LANGUAGES = ['auto', 'zh', 'en', 'yue', 'ja', 'ko']

export const name = 'voice-deepseek-asr'

/** Waits until the experimental speech service is mounted. */
export const inject = ['speechToText']

/**
 * Register the recognizer for as long as the plugin is active.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {Record<string, unknown> | undefined} config - optional row overrides.
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  const provider = {
    info: {
      id: options.providerId,
      name: 'DeepSeek Cloud',
      location: 'cloud',
      languages: LANGUAGES,
    },
    transcribe: (input, signal) => transcribe(ctx, options, input, signal),
  }
  ctx.effect(() => ctx.speechToText.register(provider))
  console.info(`[voice-deepseek-asr] provider "${options.providerId}" registered for ${options.endpoint}`)
}

/** Validate row overrides once, at activation. */
function resolveOptions(config) {
  const raw = config ?? {}
  const endpoint = new URL(stringOption(raw.endpoint, DEFAULT_ENDPOINT, 'endpoint'))
  const loopback = endpoint.hostname === 'localhost' || endpoint.hostname === '127.0.0.1' || endpoint.hostname === '[::1]'
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && loopback)) {
    throw new Error('voice-deepseek-asr: endpoint must be an HTTPS URL (HTTP is allowed on loopback only)')
  }
  return {
    providerId: stringOption(raw.providerId, 'deepseek-asr', 'providerId'),
    endpoint: endpoint.toString(),
    apiKeyEnv: stringOption(raw.apiKeyEnv, DEFAULT_API_KEY_ENV, 'apiKeyEnv'),
    timeoutMs: positiveInteger(raw.timeoutMs, 60_000, 'timeoutMs'),
    maxRequestBytes: positiveInteger(raw.maxRequestBytes, 8 * 1024 * 1024, 'maxRequestBytes'),
    maxDurationSeconds: positiveNumber(raw.maxDurationSeconds, 120, 'maxDurationSeconds'),
  }
}

function stringOption(value, fallback, field) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.length === 0) throw new Error(`voice-deepseek-asr: ${field} must be a non-empty string`)
  return value
}

function positiveInteger(value, fallback, field) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`voice-deepseek-asr: ${field} must be a positive integer`)
  return value
}

function positiveNumber(value, fallback, field) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`voice-deepseek-asr: ${field} must be a positive number`)
  }
  return value
}

/**
 * Recognize one complete recording.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {ReturnType<typeof resolveOptions>} options - resolved row options.
 * @param {{ audio: Uint8Array, language: string }} input - canonical WAV bytes.
 * @param {AbortSignal | undefined} signal - caller cancellation.
 * @returns {Promise<{ text: string, audioSeconds: number, inferenceSeconds: number }>} final transcript.
 */
async function transcribe(ctx, options, input, signal) {
  signal?.throwIfAborted()
  const recordingSeconds = validateWave(input.audio, options.maxDurationSeconds)
  if (input.audio.byteLength > options.maxRequestBytes) {
    throw new Error(`The recording is ${input.audio.byteLength} bytes; the service accepts at most ${options.maxRequestBytes}`)
  }

  const started = performance.now()
  const authorization = await authorize(ctx, options, signal)
  const { body, contentType } = multipartBody(input.audio)
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])

  let response
  try {
    response = await fetch(options.endpoint, {
      method: 'POST',
      body,
      redirect: 'error',
      signal: combined,
      headers: { ...authorization.headers, 'content-type': contentType },
    })
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw new Error(`DeepSeek speech recognition timed out after ${options.timeoutMs} ms`)
    throw new Error(`DeepSeek speech recognition request failed: ${describe(error)}`)
  }

  if (response.status === 401) {
    try { await response.body?.cancel() } catch { /* The status already decided the outcome. */ }
    // A rejected account grant must not keep authorizing later requests.
    if (authorization.kind === 'account') await authorization.reject()
    throw new Error(authorization.kind === 'account'
      ? 'The DeepSeek account sign-in was rejected; sign in again and retry.'
      : 'The DeepSeek API key was rejected; update DEEPSEEK_API_KEY and retry.')
  }

  const text = await response.text()
  if (text.length > RESPONSE_LIMIT) throw new Error('DeepSeek speech recognition returned an unexpected response size')
  const payload = parseJson(text)

  if (response.status !== 200) {
    const detail = typeof payload?.error?.message === 'string' ? `: ${payload.error.message.slice(0, 200)}` : ''
    throw new Error(`DeepSeek speech recognition failed (HTTP ${response.status})${detail}`)
  }
  if (typeof payload?.text !== 'string') throw new Error('DeepSeek speech recognition returned an invalid result')

  return {
    text: payload.text,
    audioSeconds: typeof payload.duration_ms === 'number' ? payload.duration_ms / 1000 : recordingSeconds,
    inferenceSeconds: (performance.now() - started) / 1000,
  }
}

/**
 * Pick the first available credential: signed-in account, then API key.
 * @returns request headers and, for an account grant, its rejection hook.
 */
async function authorize(ctx, options, signal) {
  signal?.throwIfAborted()
  const account = ctx.get('deepseekAccount')
  if (account?.resolveToken !== undefined) {
    let token
    try {
      token = await account.resolveToken(options.endpoint)
    } catch (error) {
      // A broken local grant falls through to the API key instead of failing the recording.
      console.warn(`[voice-deepseek-asr] account grant is unreadable: ${describe(error)}`)
    }
    if (typeof token === 'string' && token.length > 0) {
      return {
        kind: 'account',
        headers: { [ACCOUNT_TOKEN_HEADER]: token },
        reject: async () => {
          try { await account.rejectToken?.(token) } catch (error) {
            console.warn(`[voice-deepseek-asr] could not revoke the rejected grant: ${describe(error)}`)
          }
        },
      }
    }
  }

  const credentials = ctx.get('credentials')
  if (credentials?.resolve !== undefined) {
    const resolved = await credentials.resolve(options.apiKeyEnv)
    if (resolved?.value) {
      return { kind: 'api-key', headers: { authorization: `Bearer ${resolved.value}` } }
    }
  }

  throw new Error(
    'DeepSeek cloud recognition needs a signed-in DeepSeek account or a configured DEEPSEEK_API_KEY credential.',
  )
}

/** Encode the recording as the service's single `file` field. */
function multipartBody(recording) {
  const boundary = `dsh-speech-${randomUUID()}`
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
    recording,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

/**
 * Validate the browser's canonical 16 kHz mono PCM16 WAV before uploading it.
 * @returns duration in seconds.
 */
function validateWave(audio, maxDurationSeconds) {
  const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  if (
    data.length < 46
    || data.toString('ascii', 0, 4) !== 'RIFF'
    || data.toString('ascii', 8, 12) !== 'WAVE'
    || data.toString('ascii', 12, 16) !== 'fmt '
    || data.readUInt32LE(16) !== 16
    || data.readUInt16LE(20) !== 1
    || data.readUInt16LE(22) !== 1
    || data.readUInt32LE(24) !== 16_000
    || data.readUInt32LE(28) !== 32_000
    || data.readUInt16LE(32) !== 2
    || data.readUInt16LE(34) !== 16
    || data.toString('ascii', 36, 40) !== 'data'
    || data.readUInt32LE(4) !== data.length - 8
    || data.readUInt32LE(40) !== data.length - 44
    || (data.length - 44) % 2 !== 0
  ) {
    throw new Error('Audio must be a canonical 16 kHz mono PCM16 WAV recording')
  }
  const seconds = (data.length - 44) / 32_000
  if (seconds > maxDurationSeconds) throw new Error(`Audio exceeds ${maxDurationSeconds} seconds`)
  return seconds
}

function parseJson(text) {
  try { return JSON.parse(text) } catch { return undefined }
}

/** Name a transport failure with its underlying cause, which fetch wraps as `fetch failed`. */
function describe(error) {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause instanceof Error ? error.cause.message : undefined
  return cause === undefined ? error.message : `${error.message} (${cause})`
}
