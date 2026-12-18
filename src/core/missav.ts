import type { DirectLinkParams, M3U8Params, Options } from '../types'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import axios, { AxiosError } from 'axios'
import { DEFAULT_OPTIONS } from '../constants'
import { resolveConfig } from '../options'
import { logger } from '../utils/logger'
import { sleep } from '../utils/sleep'

// MissAV streams live on surrit.com behind Cloudflare. Bun's own HTTP client is
// rejected there with a 403 bot challenge, so requests are retried with backoff
// and fall back to the system curl binary when the runtime client is blocked.
// Segments are written as resumable parts, so an interrupted download can be
// restarted without re-fetching what is already on disk.
const MISSAV_SITE = 'https://missav.ws'
const MISSAV_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const DEFAULT_CONCURRENCY = 8
const DEFAULT_RETRIES = 5
const DEFAULT_RETRY_DELAY_MS = 1000
const MAX_RETRY_DELAY_MS = 30000
const PROGRESS_INTERVAL = 100
const CURL_CANDIDATES = [
  'C:/Windows/System32/curl.exe',
  '/usr/bin/curl',
  '/bin/curl',
]

interface ClientOptions {
  proxy?: Options['proxy']
  timeout?: number
  retries?: number
}

export interface MissavClient {
  getText: (url: string) => Promise<string>
  getToFile: (url: string, destination: string) => Promise<void>
}

class HttpError extends Error {
  status: number
  retryAfterMs: number | null

  constructor(status: number, message: string, retryAfterMs: number | null = null) {
    super(message)
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

function missavHeaders(): Record<string, string> {
  return {
    'User-Agent': MISSAV_USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Origin': MISSAV_SITE,
    'Referer': `${MISSAV_SITE}/`,
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
  }
}

function resolveCurlPath(): string | null {
  const envPath = process.env.PATH || process.env.Path || ''
  const dirs = envPath.includes(';')
    ? envPath.split(';')
    : envPath.split(':')

  for (const dir of dirs) {
    for (const name of ['curl.exe', 'curl']) {
      const candidate = dir
        ? path.join(dir, name)
        : ''

      if (candidate && existsSync(candidate)) {
        return candidate
      }
    }
  }

  for (const candidate of CURL_CANDIDATES) {
    if (existsSync(candidate)) {
      return candidate
    }
  }

  return null
}

function runCurl(curlPath: string, args: string[]): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>()
  const child = spawn(curlPath, args)
  let statusText = ''
  let stderrText = ''

  child.stdout.on('data', (chunk) => {
    statusText += String(chunk)
  })

  child.stderr.on('data', (chunk) => {
    stderrText += String(chunk)
  })

  child.on('error', reject)

  child.on('close', () => {
    const status = Number(statusText.trim())

    if (!Number.isFinite(status)) {
      reject(new Error(`curl failed: ${stderrText.trim() || statusText.trim()}`))
      return
    }

    resolve(status)
  })

  return promise
}

export function createMissavClient(clientOptions: ClientOptions): MissavClient {
  const headers = missavHeaders()
  const timeout = clientOptions.timeout ?? DEFAULT_OPTIONS.timeout ?? 20000
  const retries = clientOptions.retries ?? DEFAULT_RETRIES
  const proxy = clientOptions.proxy
  const proxyUrl = proxy?.host
    ? `${proxy.protocol ?? 'http'}://${proxy.host}:${proxy.port ?? 80}`
    : undefined
  const curlPath = resolveCurlPath()
  let useCurl = false

  const fetchWithAxios = async (url: string, destination: string) => {
    try {
      const response = await axios.get(url, {
        headers,
        proxy,
        timeout,
        responseType: 'arraybuffer',
      })

      await writeFile(destination, Buffer.from(response.data))

      return response.status
    }
    catch (error) {
      // axios throws on 4xx/5xx, so normalise the status for the retry loop.
      if (error instanceof AxiosError && error.response) {
        const status = error.response.status
        const retryAfter = Number(error.response.headers['retry-after'])

        throw new HttpError(
          status,
          `HTTP ${status} from ${url}`,
          Number.isFinite(retryAfter)
            ? retryAfter * 1000
            : null,
        )
      }

      throw error
    }
  }

  const fetchWithCurl = async (url: string, destination: string) => {
    const args = [
      '-sL',
      '--max-time',
      String(Math.ceil(timeout / 1000)),
      '-w',
      '%{http_code}',
      '-o',
      destination,
    ]

    if (proxyUrl) {
      args.push('-x', proxyUrl)
    }

    for (const [key, value] of Object.entries(headers)) {
      args.push('-H', `${key}: ${value}`)
    }

    args.push(url)

    return runCurl(curlPath!, args)
  }

  const request = async (url: string, destination: string) => {
    let lastError: Error = new Error(`Failed to request ${url}`)

    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const status = useCurl
          ? await fetchWithCurl(url, destination)
          : await fetchWithAxios(url, destination)

        if (status >= 200 && status < 300) {
          return status
        }

        lastError = new HttpError(status, `HTTP ${status} from ${url}`)
      }
      catch (error) {
        lastError = error instanceof Error
          ? error
          : new Error(String(error))
      }

      // Cloudflare answers 403 for Bun's TLS fingerprint; curl gets through.
      if (lastError instanceof HttpError && lastError.status === 403 && curlPath && !useCurl) {
        useCurl = true
        logger.warn('MissAV rejected the runtime HTTP client (403); using curl for this download.')
        continue
      }

      if (attempt < retries) {
        const delay = lastError instanceof HttpError && lastError.retryAfterMs
          ? Math.min(lastError.retryAfterMs, MAX_RETRY_DELAY_MS)
          : Math.min(DEFAULT_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS)

        logger.warn(`MissAV request failed (${lastError.message}); retry ${attempt + 1}/${retries} in ${delay} ms.`)
        await sleep(delay)
      }
    }

    throw lastError
  }

  return {
    async getText(url: string) {
      const bodyPath = path.join(tmpdir(), `missav-body-${Date.now()}`)

      try {
        await request(url, bodyPath)

        return await readFile(bodyPath, 'utf8')
      }
      finally {
        await rm(bodyPath, { force: true })
      }
    },
    async getToFile(url: string, destination: string) {
      await request(url, destination)

      if (!existsSync(destination) || statSync(destination).size === 0) {
        throw new Error(`MissAV request for ${url} returned no data.`)
      }
    },
  }
}

function parseSegmentUrls(playlist: string, playlistUrl: string): string[] {
  const segments: string[] = []

  for (const line of playlist.split('\n')) {
    const trimmed = line.trim()

    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }

    segments.push(trimmed.startsWith('http')
      ? trimmed
      : new URL(trimmed, playlistUrl).href)
  }

  return segments
}

async function downloadHlsPlaylist(client: MissavClient, playlistUrl: string, outputPath: string, concurrency: number) {
  const playlist = await client.getText(playlistUrl)
  const segments = parseSegmentUrls(playlist, playlistUrl)

  if (segments.length === 0) {
    throw new Error(`MissAV playlist ${playlistUrl} contains no segments.`)
  }

  const partsDir = `${outputPath}.parts`
  await mkdir(partsDir, { recursive: true })

  const partPath = (index: number) => path.join(partsDir, `part-${String(index).padStart(6, '0')}.ts`)

  let nextIndex = 0
  let completed = 0
  let resumed = 0
  let totalBytes = 0

  const worker = async () => {
    while (nextIndex < segments.length) {
      const index = nextIndex++
      const destination = partPath(index)

      if (existsSync(destination) && statSync(destination).size > 0) {
        totalBytes += statSync(destination).size
        completed++
        resumed++
        continue
      }

      const tmpPath = `${destination}.tmp`
      await client.getToFile(segments[index], tmpPath)
      await rename(tmpPath, destination)

      totalBytes += statSync(destination).size
      completed++

      if (completed % PROGRESS_INTERVAL === 0) {
        logger.info(`MissAV segments ${completed}/${segments.length} (${(totalBytes / 1048576).toFixed(1)} MB)`)
      }
    }
  }

  await Promise.all(Array.from({
    length: Math.max(1, concurrency),
  }, () => worker()))

  if (completed < segments.length) {
    throw new Error(`MissAV download incomplete: ${completed}/${segments.length} segments fetched.`)
  }

  logger.info(`MissAV segments complete (${(totalBytes / 1048576).toFixed(1)} MB), concatenating to ${outputPath}`)

  const stream = createWriteStream(outputPath)
  const closed = Promise.withResolvers<void>()
  stream.once('close', closed.resolve)
  stream.once('error', closed.reject)

  for (let index = 0; index < segments.length; index++) {
    stream.write(await readFile(partPath(index)))
  }

  stream.end()
  await closed.promise

  await rm(partsDir, { recursive: true, force: true })

  logger.info(`MissAV download finished: ${outputPath} (${resumed} segments resumed)`)
}

// The page hides the stream id as a reversed, pipe-separated UUID:
// "m3u8|4d7f280b4331|8c85|4dd1|55f2|be4c11ee|com|surrit|https|video".
function extractUuid(html: string): string | null {
  const match = html.match(/m3u8\|([a-f0-9|]+)\|com\|surrit\|https\|video/)

  if (!match) {
    return null
  }

  return match[1].split('|').reverse().join('-')
}

// surrit.com serves a master playlist whose entries are quality variants; pick
// the highest resolution rather than relying on the order they appear in.
async function resolveVariantPlaylist(client: MissavClient, masterUrl: string): Promise<string> {
  const master = await client.getText(masterUrl)
  let bestUrl = masterUrl
  let bestHeight = -1

  for (const line of master.split('\n')) {
    const trimmed = line.trim()

    if (!trimmed || trimmed.startsWith('#') || !/video\.m3u8$/i.test(trimmed)) {
      continue
    }

    const label = path.basename(path.dirname(trimmed))
    const height = Number(label.match(/(\d+)p$/i)?.[1] ?? label.match(/x(\d+)$/i)?.[1] ?? 0)

    if (height > bestHeight) {
      bestHeight = height
      bestUrl = new URL(trimmed, masterUrl).href
    }
  }

  return bestUrl
}

async function resolvePlaylistUrl(client: MissavClient, url: string): Promise<string | null> {
  const html = url.startsWith('missav:')
    ? await readFile(url.replace('missav:', '').trim(), 'utf8')
    : await client.getText(url)

  const uuid = extractUuid(html)

  if (!uuid) {
    return null
  }

  const masterUrl = `https://surrit.com/${uuid}/playlist.m3u8`

  return resolveVariantPlaylist(client, masterUrl)
}

export async function getMissavLink(params: DirectLinkParams, options: Partial<Options> = DEFAULT_OPTIONS) {
  const { url, cwd } = params

  if (!url) {
    logger.error('url is required for getMissavLink.')
    return null
  }

  const config = await resolveConfig(options, cwd)
  const client = createMissavClient({ proxy: config.proxy, timeout: config.timeout })
  const m3u8Link = await resolvePlaylistUrl(client, url)

  if (!m3u8Link) {
    logger.error('Failed to resolve MissAV m3u8 link; skipping this item.')
    return null
  }

  return { url: m3u8Link, type: 'm3u8' }
}

export async function downloadMissav(params: M3U8Params | M3U8Params[], options: Partial<Options> = DEFAULT_OPTIONS) {
  const list = Array.isArray(params)
    ? params
    : [params]

  const config = await resolveConfig(options, list[0]?.cwd)
  const client = createMissavClient({
    proxy: config.proxy,
    timeout: config.timeout,
    retries: list[0]?.retries,
  })

  for (const param of list) {
    const { url, path: savePath } = param

    if (!url || !savePath) {
      logger.error('MissAV download needs a url and an output path; skipping this item.')
      continue
    }

    const playlistUrl = await resolvePlaylistUrl(client, url)

    if (!playlistUrl) {
      logger.error(`Failed to resolve MissAV m3u8 link for ${url}; skipping this item.`)
      continue
    }

    logger.info(`MissAV HLS stream: ${playlistUrl}`)

    await downloadHlsPlaylist(client, playlistUrl, savePath, param.concurrency ?? DEFAULT_CONCURRENCY)
  }
}
