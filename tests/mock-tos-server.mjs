import { createHash, createHmac, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}
function hmac(key, data, enc) {
  const h = createHmac('sha256', key).update(data)
  return enc ? h.digest(enc) : h.digest()
}
function encodeRfc3986(v) {
  return encodeURIComponent(String(v)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

// 严格校验 AWS4-HMAC-SHA256 请求头签名与 URL 预签名，并提供内存模拟火山云 TOS S3 服务
export async function createMockTosServer({ bucket = 'vf-shanghai-std', region = 'cn-shanghai', ak = 'AK_TEST_SH', sk = 'SK_TEST_SECRET_2026' } = {}) {
  const objects = new Map()
  const uploads = new Map()
  const requestsLog = []

  function verifySignature(req, urlObj) {
    const auth = req.headers.authorization || ''
    if (auth.startsWith('AWS4-HMAC-SHA256 ')) {
      const credMatch = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request/.exec(auth)
      const signedHeadersMatch = /SignedHeaders=([^,\s]+)/.exec(auth)
      const sigMatch = /Signature=([0-9a-f]{64})/.exec(auth)
      if (!credMatch || !signedHeadersMatch || !sigMatch) return false
      if (credMatch[1] !== ak || credMatch[3] !== region) return false
      const dateStamp = credMatch[2]
      const amzDate = req.headers['x-amz-date'] || ''
      const payloadHash = req.headers['x-amz-content-sha256'] || 'UNSIGNED-PAYLOAD'
      const signedHeaderNames = signedHeadersMatch[1].split(';')
      const canonicalHeaders = signedHeaderNames.map(h => `${h}:${String(req.headers[h] || '').trim()}\n`).join('')
      const queryPairs = [...urlObj.searchParams.entries()].map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
      queryPairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)))
      const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&')
      const canonicalReq = [
        req.method.toUpperCase(),
        urlObj.pathname,
        canonicalQuery,
        canonicalHeaders,
        signedHeadersMatch[1],
        payloadHash,
      ].join('\n')
      const scope = `${dateStamp}/${region}/s3/aws4_request`
      const strToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n')
      const kSigning = hmac(hmac(hmac(hmac(`AWS4${sk}`, dateStamp), region), 's3'), 'aws4_request')
      const expected = hmac(kSigning, strToSign, 'hex')
      return expected === sigMatch[1]
    }

    if (urlObj.searchParams.get('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256') {
      const providedSig = urlObj.searchParams.get('X-Amz-Signature') || ''
      const cred = urlObj.searchParams.get('X-Amz-Credential') || ''
      const amzDate = urlObj.searchParams.get('X-Amz-Date') || ''
      const signedHeaders = urlObj.searchParams.get('X-Amz-SignedHeaders') || 'host'
      const [credAk, dateStamp, credRegion] = cred.split('/')
      if (credAk !== ak || credRegion !== region) return false
      const queryPairs = [...urlObj.searchParams.entries()]
        .filter(([k]) => k !== 'X-Amz-Signature')
        .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
      queryPairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)))
      const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&')
      const canonicalHeaders = signedHeaders.split(';').map(h => `${h}:${String(req.headers[h] || '').trim()}\n`).join('')
      const canonicalReq = [
        req.method.toUpperCase(),
        urlObj.pathname,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        'UNSIGNED-PAYLOAD',
      ].join('\n')
      const scope = `${dateStamp}/${region}/s3/aws4_request`
      const strToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n')
      const kSigning = hmac(hmac(hmac(hmac(`AWS4${sk}`, dateStamp), region), 's3'), 'aws4_request')
      const expected = hmac(kSigning, strToSign, 'hex')
      return expected === providedSig
    }
    return false
  }

  const server = createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://${req.headers.host}`)
    requestsLog.push({ method: req.method, path: urlObj.pathname, query: urlObj.search, viaPresign: urlObj.searchParams.has('X-Amz-Signature') })

    if (!verifySignature(req, urlObj)) {
      res.writeHead(403, { 'Content-Type': 'application/xml' })
      res.end('<Error><Code>SignatureDoesNotMatch</Code><Message>Signature mismatch</Message></Error>')
      return
    }

    const prefix = `/${bucket}`
    if (!urlObj.pathname.startsWith(prefix)) {
      res.writeHead(404)
      res.end()
      return
    }
    const rawKey = decodeURIComponent(urlObj.pathname.slice(prefix.length).replace(/^\/+/, ''))

    const chunks = []
    for await (const c of req) chunks.push(c)
    const bodyBuf = Buffer.concat(chunks)

    if (req.method === 'GET' && !rawKey && urlObj.searchParams.get('list-type') === '2') {
      const qPrefix = urlObj.searchParams.get('prefix') || ''
      const maxKeys = Number(urlObj.searchParams.get('max-keys') || 1000)
      const matched = [...objects.entries()]
        .filter(([k]) => !qPrefix || k.startsWith(qPrefix))
        .sort((a, b) => a[0].localeCompare(b[0]))
        .slice(0, maxKeys)
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<ListBucketResult>',
        '<IsTruncated>false</IsTruncated>',
        ...matched.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.bytes.length}</Size><LastModified>${v.lastModified}</LastModified></Contents>`),
        '</ListBucketResult>',
      ].join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(xml)
      return
    }

    if (req.method === 'POST' && urlObj.searchParams.has('uploads')) {
      const uploadId = randomUUID().replace(/-/g, '')
      uploads.set(uploadId, {
        key: rawKey,
        contentType: req.headers['content-type'] || 'application/octet-stream',
        parts: new Map(),
      })
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${rawKey}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
      return
    }

    if (req.method === 'PUT' && urlObj.searchParams.has('uploadId') && urlObj.searchParams.has('partNumber')) {
      const uploadId = urlObj.searchParams.get('uploadId')
      const partNumber = Number(urlObj.searchParams.get('partNumber'))
      const up = uploads.get(uploadId)
      if (!up || up.key !== rawKey) {
        res.writeHead(404)
        res.end()
        return
      }
      const etag = `"${sha256Hex(bodyBuf).slice(0, 32)}"`
      up.parts.set(partNumber, { bytes: bodyBuf, etag })
      res.writeHead(200, { ETag: etag })
      res.end()
      return
    }

    if (req.method === 'GET' && urlObj.searchParams.has('uploadId')) {
      const up = uploads.get(urlObj.searchParams.get('uploadId'))
      if (!up || up.key !== rawKey) {
        res.writeHead(404)
        res.end()
        return
      }
      const sortedParts = [...up.parts.entries()].sort((a, b) => a[0] - b[0])
      const xml = [
        '<ListPartsResult>',
        '<IsTruncated>false</IsTruncated>',
        ...sortedParts.map(([num, p]) => `<Part><PartNumber>${num}</PartNumber><ETag>${p.etag}</ETag><Size>${p.bytes.length}</Size></Part>`),
        '</ListPartsResult>',
      ].join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(xml)
      return
    }

    if (req.method === 'POST' && urlObj.searchParams.has('uploadId')) {
      const uploadId = urlObj.searchParams.get('uploadId')
      const up = uploads.get(uploadId)
      if (!up || up.key !== rawKey) {
        res.writeHead(404)
        res.end()
        return
      }
      const xmlIn = bodyBuf.toString('utf8')
      const partBuffers = []
      for (const m of xmlIn.matchAll(/<Part>\s*<PartNumber>(\d+)<\/PartNumber>\s*<ETag>([^<]+)<\/ETag>\s*<\/Part>/g)) {
        const pNum = Number(m[1])
        const stored = up.parts.get(pNum)
        if (!stored) {
          res.writeHead(400, { 'Content-Type': 'application/xml' })
          res.end('<Error><Code>InvalidPart</Code><Message>Missing part</Message></Error>')
          return
        }
        partBuffers.push(stored.bytes)
      }
      const merged = Buffer.concat(partBuffers)
      const etag = `"${sha256Hex(merged).slice(0, 32)}-${partBuffers.length}"`
      objects.set(rawKey, {
        bytes: merged,
        contentType: up.contentType,
        etag,
        lastModified: new Date().toISOString(),
      })
      uploads.delete(uploadId)
      res.writeHead(200, { 'Content-Type': 'application/xml', ETag: etag })
      res.end(`<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${rawKey}</Key><ETag>${etag}</ETag></CompleteMultipartUploadResult>`)
      return
    }

    if (req.method === 'DELETE' && urlObj.searchParams.has('uploadId')) {
      uploads.delete(urlObj.searchParams.get('uploadId'))
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'PUT' && req.headers['x-amz-copy-source']) {
      const copySrc = decodeURIComponent(String(req.headers['x-amz-copy-source'])).replace(new RegExp(`^/?${bucket}/`), '')
      const srcObj = objects.get(copySrc)
      if (!srcObj) {
        res.writeHead(404, { 'Content-Type': 'application/xml' })
        res.end('<Error><Code>NoSuchKey</Code><Message>Source missing</Message></Error>')
        return
      }
      objects.set(rawKey, {
        bytes: Buffer.from(srcObj.bytes),
        contentType: srcObj.contentType,
        etag: srcObj.etag,
        lastModified: new Date().toISOString(),
      })
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(`<CopyObjectResult><ETag>${srcObj.etag}</ETag></CopyObjectResult>`)
      return
    }

    if (req.method === 'PUT') {
      const etag = `"${sha256Hex(bodyBuf).slice(0, 32)}"`
      objects.set(rawKey, {
        bytes: bodyBuf,
        contentType: req.headers['content-type'] || 'application/octet-stream',
        etag,
        lastModified: new Date().toISOString(),
      })
      res.writeHead(200, { ETag: etag })
      res.end()
      return
    }

    if (req.method === 'HEAD' || req.method === 'GET') {
      const obj = objects.get(rawKey)
      if (!obj) {
        res.writeHead(404)
        res.end()
        return
      }
      const outType = urlObj.searchParams.get('response-content-type') || obj.contentType
      const outDisp = urlObj.searchParams.get('response-content-disposition') || ''
      const range = req.headers.range
      if (range && req.method === 'GET') {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range)
        const total = obj.bytes.length
        const start = m?.[1] ? Number(m[1]) : Math.max(0, total - Number(m?.[2] || 0))
        const end = m?.[1] && m?.[2] ? Math.min(total - 1, Number(m[2])) : total - 1
        if (!m || start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` })
          res.end()
          return
        }
        const slice = obj.bytes.subarray(start, end + 1)
        res.writeHead(206, {
          'Content-Type': outType,
          'Content-Length': slice.length,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          ETag: obj.etag,
          ...(outDisp ? { 'Content-Disposition': outDisp } : {}),
        })
        res.end(slice)
        return
      }
      res.writeHead(200, {
        'Content-Type': outType,
        'Content-Length': obj.bytes.length,
        'Accept-Ranges': 'bytes',
        ETag: obj.etag,
        'Last-Modified': obj.lastModified,
        ...(outDisp ? { 'Content-Disposition': outDisp } : {}),
      })
      res.end(req.method === 'HEAD' ? undefined : obj.bytes)
      return
    }

    if (req.method === 'DELETE') {
      objects.delete(rawKey)
      res.writeHead(204)
      res.end()
      return
    }

    res.writeHead(405)
    res.end()
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}`
  return {
    server,
    endpoint,
    bucket,
    region,
    ak,
    sk,
    objects,
    uploads,
    requestsLog,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
