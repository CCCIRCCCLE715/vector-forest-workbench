import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const dir = await mkdtemp(join(tmpdir(), 'workbench-covers-'))
const images = join(dir, 'cover-images')
Object.assign(process.env, {
  WORKBENCH_DATA: dir, VERCEL: '0', OSS_BUCKET: '',
  WORKBENCH_AI_BASE_URL: 'https://mock.invalid/v1', WORKBENCH_AI_API_KEY: 'mock',
  WORKBENCH_AI_TEXT_MODEL: 'text', WORKBENCH_AI_IMAGE_MODEL: 'image',
})
const { adaptHorizontalCovers, cleanupExpiredCoverHistory, finalizeCover, generateCover, listCoverHistory } = await import('../cover.mjs')
const { writeJson } = await import('../storage.mjs')
const { saveStudioCover } = await import('../studio.mjs')

test.beforeEach(async () => {
  await mkdir(images, { recursive: true })
  await writeJson('workbench.json', { projects: [] })
  await writeJson('cover-history.json', { items: [] })
})
test.after(async () => rm(dir, { recursive: true, force: true }))

async function imageRecord(docKey, isFinal = false) {
  const id = randomUUID()
  await writeFile(join(images, id + '.png'), 'original')
  return { id, docKey, isFinal, imageUrl: '/api/workbench?coverImage=' + id + '.png' }
}

test('文档与封面不匹配或仅有文案时不能定稿，也不会重置原文档的最终版', async () => {
  const final = await imageRecord('project:A', true)
  const other = await imageRecord('project:B')
  const text = { id: 'text', docKey: final.docKey, imageUrl: '' }
  const items = [final, other, text]
  await writeJson('cover-history.json', { items })
  await assert.rejects(finalizeCover({ id: other.id, docKey: final.docKey }), { status: 409 })
  await assert.rejects(finalizeCover(text), { status: 400 })
  assert.deepEqual(await listCoverHistory(), items)
})

test('清理过期草稿时保留项目已采用的封面，项目更换后再清理', async () => {
  const final = await imageRecord('project:A', true)
  const draft = await imageRecord('project:A')
  const project = { id: 'A' }
  saveStudioCover(project, { coverImageUrl: draft.imageUrl })
  await writeJson('workbench.json', { projects: [project] })
  await writeJson('cover-history.json', { items: [final, { ...draft, expiresAt: '2020-01-01' }] })
  assert.equal((await cleanupExpiredCoverHistory()).cleanedCount, 0)
  assert.equal(await readFile(join(images, draft.id + '.png'), 'utf8'), 'original')
  saveStudioCover(project, { coverImageUrl: final.imageUrl })
  await writeJson('workbench.json', { projects: [project] })
  assert.equal((await cleanupExpiredCoverHistory()).cleanedCount, 1)
  await assert.rejects(readFile(join(images, draft.id + '.png')), { code: 'ENOENT' })
})

const creative = { firstSight: '举着手机的主角', highlight: '三分钟做出小游戏', idea: '角色从手机中跃出' }
const completeBrief = { script: '测试脚本'.repeat(12), faceMode: 'none', creative, directions: ['perspective'] }

test('生成封面前必须填完三个创意字段并选择有效构图，缺项不会调用模型', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('不应发起请求') })
  for (const [field, name] of Object.entries({ firstSight: '视觉主体', highlight: '视频看点', idea: '画面创意' })) {
    await assert.rejects(generateCover({ ...completeBrief, creative: { ...creative, [field]: '  ' } }), {
      status: 400, message: '请填写' + name,
    })
  }
  for (const directions of [undefined, [], ['unknown'], 'subject']) {
    await assert.rejects(generateCover({ ...completeBrief, directions, direction: '自填' }), {
      status: 400, message: '请至少选择一个构图方向',
    })
  }
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(await listCoverHistory(), [])
})

test('多个构图方向按选项顺序去重，保留创意原意', async () => {
  const { coverCreative } = await import('../cover-creative.mjs')
  const brief = coverCreative(creative, ['perspective', 'subject', 'subject'])
  assert.equal(brief.issue, '')
  assert.deepEqual(brief.creative, creative)
  assert.deepEqual(brief.directions, ['subject', 'perspective'])
  assert.match(brief.direction, /突出主体.*强透视效果/)
})

test('历史超过 200 条时仍能查到早期定稿', async t => {
  const final = await imageRecord('project:A', true)
  const items = Array.from({ length: 199 }, (_, i) => ({ id: String(i), docKey: 'project:B' }))
  await writeJson('cover-history.json', { items: [...items, final] })
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).endsWith('/chat/completions')) {
      const brief = { coverTitle: '测试封面', titles: ['测试标题'], post: '测试文案', style: 'minimal' }
      return Response.json({ choices: [{ message: { content: JSON.stringify(brief) } }] })
    }
    return Response.json({ data: [{ b64_json: 'aW1hZ2U=' }] })
  })
  const created = await generateCover({ ...completeBrief, projectId: 'B' })
  assert.ok(created.imageUrl)
  assert.deepEqual(await listCoverHistory(final.docKey), [final])
})

test('横版延展使用竖版定稿作为参考，按 16:9 和 4:3 分别请求尺寸', async t => {
  const final = await imageRecord('project:A', true)
  await writeJson('cover-history.json', { items: [final] })
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    requests.push({ size: body.get('size'), ref: await body.get('image[]').text() })
    return Response.json({ data: [{ b64_json: 'aW1hZ2U=' }] })
  })
  const { item } = await adaptHorizontalCovers(final)
  assert.deepEqual(requests, [{ size: '1536x864', ref: 'original' }, { size: '1536x1152', ref: 'original' }])
  assert.ok(item.variants['16:9'].imageUrl && item.variants['4:3'].imageUrl)
})

test('横版仅生成一张时不能报告双版成功，不留残图或覆盖已有记录', async t => {
  const final = await imageRecord('project:A', true)
  await writeJson('cover-history.json', { items: [final] })
  const before = await readdir(images)
  let request = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: ++request === 1 ? [{ b64_json: 'aW1hZ2U=' }] : [] }))
  await assert.rejects(adaptHorizontalCovers(final), { status: 502 })
  assert.deepEqual(await listCoverHistory(), [final])
  assert.deepEqual(await readdir(images), before)
})

test('同项目切换飞书文档时分别保存草稿，同一分享链接的参数变化不影响草稿', async () => {
  const { coverDraftKey, coverDocumentUrl } = await import('../src/cover-draft.js')
  const url = 'https://demo.feishu.cn/docx/Abc'
  assert.equal(coverDocumentUrl(url + '/?from=copy#b'), url)
  assert.equal(coverDraftKey('A', url + '/?from=copy#b'), coverDraftKey('A', url))
  assert.notEqual(coverDraftKey('A', url), coverDraftKey('A', url + '2'))
  assert.notEqual(coverDraftKey('A', url), coverDraftKey('B', url))
  assert.equal(coverDraftKey('A', ''), 'A')
})

test('项目采用勾选并编辑过的标题和文案，不更改图片标题，未勾选时保留原始结果', async () => {
  const { coverOutput } = await import('../src/cover-draft.js')
  const draft = await imageRecord('project:A')
  const result = { ...draft, coverTitle: '图上标题', post: '原文案', titles: ['原标题'] }
  const project = { id: 'A' }
  saveStudioCover(project, coverOutput(result, '勾选标题', '编辑后的正文'))
  const { artifacts } = project.workflow
  assert.deepEqual(artifacts.titles, ['勾选标题'])
  assert.equal(artifacts.post, '编辑后的正文')
  assert.equal(artifacts.coverTitle, '图上标题')
  assert.equal(artifacts.coverImageUrl, draft.imageUrl)
  assert.equal(coverOutput(result, '', '').post, result.post)
  assert.deepEqual(coverOutput(result).titles, result.titles)
})
