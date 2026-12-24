import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync } from 'node:zlib'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('Step 1：SQLite WAL 存储引擎、旧 JSON 单事务无损迁移、乐观锁并发冲突、topics_index 索引同步、media_objects 台账与 14 份快照备份', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-sqlite-step1-'))
  const prevData = process.env.WORKBENCH_DATA
  process.env.VERCEL = '0'
  process.env.WORKBENCH_DATA = dir

  // 预先写入一组模拟升级前的多目录旧版 JSON 文件
  await mkdir(join(dir, 'review-comments'), { recursive: true })
  await mkdir(join(dir, 'studio-files'), { recursive: true })
  await mkdir(join(dir, 'skills'), { recursive: true })
  await writeFile(join(dir, 'skills', 'builtin-skills.json'), JSON.stringify({ ignored: true }))

  const legacyWorkbench = {
    revision: 12,
    members: [{ id: 'u-hb', name: '黄白' }],
    projects: [{ id: 'proj-1', name: '首期实测', sourceTopicId: 't-1' }],
    stages: [{ id: 'st-1', projectId: 'proj-1', kind: '视频初稿', videos: [] }],
  }
  const legacyTopics = {
    revision: 7,
    items: [
      {
        id: 't-1',
        category: '选题',
        url: 'https://www.xiaohongshu.com/explore/6a87ed30000000002c0002e4',
        sourcePostId: 'xiaohongshu:6a87ed30000000002c0002e4',
        title: 'AI 面部真实皮肤质感拆解',
        sourceAuthor: 'DADA设计',
        sourceDescription: '原帖完整提示词拆解',
        description: '拿我们团队的角色资产图实测三组光影对比',
        tags: ['提示词', '角色资产'],
        likes: 8600,
        publishedAt: '2026-11-18',
        collectedOn: '2026-12-10',
        month: '2026-12',
        owner: { id: 'u-hb', name: '黄白' },
        recommendations: [{ id: 'r-1', author: '黄白', accountId: 'u-hb', text: '开头直给磨皮前后对比极吸睛' }],
      },
      {
        id: 't-2',
        category: '参考',
        url: 'https://www.douyin.com/video/7400000000000000001',
        sourcePostId: 'douyin:7400000000000000001',
        title: '三秒卡点开场参考',
        sourceAuthor: '阿杰剪辑',
        likes: 12500,
        publishedAt: '2026-12-01',
        collectedOn: '2026-12-11',
        month: '2026-12',
        mediaKey: 'topic-media/videos/t-2.mp4',
        thumbKey: 'topic-media/thumbs/t-2.jpg',
        mediaStatus: 'ready',
        owner: { id: 'u-ed', name: '剪辑小张' },
        recommendations: [{ id: 'r-2', author: '剪辑小张', accountId: 'u-ed', text: '音效节奏很紧' }],
      },
      {
        id: 't-del',
        category: '参考',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        title: '已删回收站卡片',
        deletedAt: '2026-12-12T00:00:00.000Z',
        recommendations: [],
      },
    ],
  }
  await writeFile(join(dir, 'workbench.json'), JSON.stringify(legacyWorkbench))
  await writeFile(join(dir, 'topics.json'), JSON.stringify(legacyTopics))
  await writeFile(join(dir, 'review-comments', 'vid-99.json'), JSON.stringify({ revision: 2, items: [{ id: 'c1', text: '第3秒字幕偏左' }] }))
  await writeFile(join(dir, 'studio-files', '11111111-1111-4111-8111-111111111111.json'), JSON.stringify({ projectId: 'proj-1', key: 'demo' }))

  const {
    closeDatabase,
    createDatabaseBackupSnapshot,
    getDbInstance,
    getMediaUsageSummary,
    listMediaObjects,
    queryTopicsIndex,
    removeMediaObjects,
    upsertMediaObject,
  } = await import('../db.mjs')
  const { deleteJson, listJsonKeys, readJson, writeJson } = await import('../storage.mjs')

  t.after(async () => {
    closeDatabase(dir)
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })

  await t.test('1. 首次启动自动单事务迁移全部旧 JSON 并重命名为 .migrated-bak，开启 WAL 模式且不误触 skills 目录', async () => {
    const inst = getDbInstance(dir)
    assert.equal(inst.migratedCount, 4)
    const journal = inst.db.prepare('PRAGMA journal_mode').get()
    assert.equal(String(journal.journal_mode).toLowerCase(), 'wal')

    // 原 JSON 已改名为 .migrated-bak，skills 目录下的静态配置保持原样
    await assert.rejects(() => stat(join(dir, 'workbench.json')), { code: 'ENOENT' })
    await assert.doesNotReject(() => stat(join(dir, 'workbench.json.migrated-bak')))
    await assert.doesNotReject(() => stat(join(dir, 'topics.json.migrated-bak')))
    await assert.doesNotReject(() => stat(join(dir, 'review-comments', 'vid-99.json.migrated-bak')))
    await assert.doesNotReject(() => stat(join(dir, 'skills', 'builtin-skills.json')))

    const wb = await readJson('workbench.json', () => null)
    assert.equal(wb.exists, true)
    assert.equal(wb.data.revision, 12)
    assert.equal(wb.data.projects[0].name, '首期实测')

    const notes = await readJson('review-comments/vid-99.json', () => null)
    assert.equal(notes.data.items[0].text, '第3秒字幕偏左')

    const studioKeys = await listJsonKeys('studio-files/')
    assert.deepEqual(studioKeys, ['studio-files/11111111-1111-4111-8111-111111111111.json'])
  })

  await t.test('2. topics_index 在迁移及后续写入时实时同步，支持多维毫秒级检索与反向项目关联', async () => {
    const allActive = queryTopicsIndex()
    assert.equal(allActive.length, 2) // 已删除的 t-del 默认不进入有效索引

    const topicOnly = queryTopicsIndex({ libraryKind: 'topic' })
    assert.equal(topicOnly.length, 1)
    assert.equal(topicOnly[0].id, 't-1')
    assert.equal(topicOnly[0].platform, 'xiaohongshu')
    assert.deepEqual(topicOnly[0].linkedProjectIds, ['proj-1'])
    assert.equal(topicOnly[0].hasCachedVideo, false)

    const cachedOnly = queryTopicsIndex({ hasCachedVideo: true })
    assert.equal(cachedOnly.length, 1)
    assert.equal(cachedOnly[0].id, 't-2')
    assert.equal(cachedOnly[0].platform, 'douyin')

    const byKeyword = queryTopicsIndex({ q: '皮肤质感 角色资产' })
    assert.equal(byKeyword.length, 1)
    assert.equal(byKeyword[0].id, 't-1')

    const byMember = queryTopicsIndex({ member: '剪辑小张' })
    assert.equal(byMember.length, 1)
    assert.equal(byMember[0].id, 't-2')
  })

  await t.test('3. readJson / writeJson 乐观锁（更新冲突与首次并发创建冲突均返回 409，无 etag 强制写入兼容）', async () => {
    const readerA = await readJson('workbench.json', () => ({}), true)
    const readerB = await readJson('workbench.json', () => ({}), true)
    assert.ok(readerA.etag)
    assert.equal(readerA.etag, readerB.etag)

    await writeJson('workbench.json', { ...readerA.data, revision: 13 }, readerA.etag)
    await assert.rejects(
      () => writeJson('workbench.json', { ...readerB.data, revision: 14 }, readerB.etag),
      err => err.status === 409,
    )

    // 首次创建新键的并发防覆盖（etag === null）
    const freshA = await readJson('brand-new.json', () => ({ count: 0 }), true)
    const freshB = await readJson('brand-new.json', () => ({ count: 0 }), true)
    assert.equal(freshA.exists, false)
    assert.equal(freshA.etag, null)
    await writeJson('brand-new.json', { count: 1 }, freshA.etag)
    await assert.rejects(
      () => writeJson('brand-new.json', { count: 2 }, freshB.etag),
      err => err.status === 409,
    )

    await deleteJson('brand-new.json')
    assert.equal((await readJson('brand-new.json', () => null)).exists, false)
  })

  await t.test('4. media_objects 媒体台账实时统计各分类占用与到期筛选', async () => {
    upsertMediaObject({
      objectKey: 'review-videos/raw/st-1/v1.mp4',
      category: 'review-raw',
      ownerId: 'u-hb',
      sizeBytes: 120 * 1024 * 1024,
      expireAfterAt: '2026-12-24T00:00:00.000Z',
    })
    upsertMediaObject({
      objectKey: 'review-videos/smooth/st-1/v1.mp4',
      category: 'review-smooth',
      ownerId: 'u-hb',
      sizeBytes: 25 * 1024 * 1024,
      expireAfterAt: '2026-12-24T00:00:00.000Z',
    })
    upsertMediaObject({
      objectKey: 'covers/final/proj-1/c1.png',
      category: 'cover-final',
      ownerId: 'u-hb',
      sizeBytes: 2 * 1024 * 1024,
    })

    const summary1 = getMediaUsageSummary()
    assert.equal(summary1.totalFiles, 3)
    assert.equal(summary1.byCategory['review-raw'].bytes, 120 * 1024 * 1024)
    assert.equal(summary1.byCategory['cover-final'].bytes, 2 * 1024 * 1024)

    const due = listMediaObjects({ expiredBefore: '2026-12-25T00:00:00.000Z' })
    assert.equal(due.length, 2)

    removeMediaObjects(['review-videos/raw/st-1/v1.mp4', 'review-videos/smooth/st-1/v1.mp4'])
    const summary2 = getMediaUsageSummary()
    assert.equal(summary2.totalFiles, 1)
    assert.equal(summary2.totalBytes, 2 * 1024 * 1024)
  })

  await t.test('5. 在线一致性 SQLite 压缩备份快照可完整解压还原，且自动只保留最近 14 份', async () => {
    for (let day = 1; day <= 16; day++) {
      const dateStr = `2026-12-${String(day).padStart(2, '0')}`
      await createDatabaseBackupSnapshot({ date: dateStr, keepCount: 14 })
    }
    const backupDir = join(dir, 'backups', 'db')
    const files = (await readdir(backupDir)).sort()
    assert.equal(files.length, 14)
    assert.equal(files[0], 'workbench-2026-12-03.sqlite.gz')
    assert.equal(files[13], 'workbench-2026-12-16.sqlite.gz')

    // 解压最新备份快照，直接用 DatabaseSync 打开校验数据完整无损
    const gzBytes = await readFile(join(backupDir, 'workbench-2026-12-16.sqlite.gz'))
    const restoredPath = join(dir, 'restored-check.sqlite')
    await writeFile(restoredPath, gunzipSync(gzBytes))
    const checkDb = new DatabaseSync(restoredPath)
    const wbRow = checkDb.prepare("SELECT revision FROM kv_documents WHERE key = 'workbench.json'").get()
    const topicCnt = checkDb.prepare('SELECT COUNT(*) AS cnt FROM topics_index WHERE is_deleted = 0').get()
    checkDb.close()
    assert.equal(wbRow.revision, 13)
    assert.equal(topicCnt.cnt, 2)
  })
})

test('旧数据迁移跳过暂存文件，空库不覆盖同日的本地和云端快照', async t => {
  const { createDatabaseBackupSnapshot, closeDatabase, kvDelete, kvListKeys } = await import('../db.mjs')
  const customDir = await mkdtemp(join(tmpdir(), 'workbench-empty-'))
  t.after(async () => {
    closeDatabase(customDir)
    await rm(customDir, { recursive: true, force: true })
  })
  const opts = { date: '2026-12-21', customDir }
  for (const name of ['skill-staging', 'local-codex-skills', 'local-gemini-skills', 'tmp']) {
    await mkdir(join(customDir, name))
    await writeFile(join(customDir, name, 'meta.json'), '{')
  }
  await writeFile(join(customDir, 'draft.tmp.json'), '{')
  assert.equal((await createDatabaseBackupSnapshot(opts)).skipped, true)
  assert.deepEqual(await readdir(customDir).then(names => names.filter(n => n.endsWith('.sqlite'))), [])
  await writeFile(join(customDir, 'workbench.json'), '{"revision":9}')
  assert.deepEqual(kvListKeys('', customDir), ['workbench.json'])
  const { objectKey } = await createDatabaseBackupSnapshot(opts)
  const path = join(customDir, objectKey)
  const original = await readFile(path)
  kvDelete('workbench.json', customDir)
  assert.equal((await createDatabaseBackupSnapshot(opts)).skipped, true)
  assert.deepEqual(await readFile(path), original)
  const storageAdapter = { isEnabled: () => true, putObject: () => assert.fail('空库不应上传') }
  assert.equal((await createDatabaseBackupSnapshot({ ...opts, storageAdapter })).skipped, true)
  assert.equal(await readFile(join(customDir, 'skill-staging', 'meta.json'), 'utf8'), '{')
})

test('每日备份按技能保留最近三个不同版本，重复备份不重传，上传失败不删旧版', async t => {
  const { createHash } = await import('node:crypto')
  const { createDatabaseBackupSnapshot, closeDatabase, kvWrite } = await import('../db.mjs')
  const customDir = await mkdtemp(join(tmpdir(), 'workbench-packages-'))
  t.after(async () => {
    closeDatabase(customDir)
    await rm(customDir, { recursive: true, force: true })
  })
  const root = join(customDir, 'skill-packages')
  const versions = join(root, 'versions', 'demo')
  await mkdir(versions, { recursive: true })
  kvWrite('skills.json', { items: [{ id: 'demo' }] }, null, customDir)
  const name = i => `270000000000${i}-${createHash('sha256').update(String(i)).digest('hex')}.zip`
  for (const i of [1, 2, 3]) await writeFile(join(versions, name(i)), String(i))
  await writeFile(join(root, 'demo.zip'), '4')
  await writeFile(join(root, 'demo.xxx.tmp.zip'), 'temp')
  const old = 'backups/skills/demo/' + name(1)
  const bucket = new Map([[old, Buffer.from('1')], ['backups/skills/demo/readme.txt', '保留']])
  let uploads = 0
  const storageAdapter = {
    isEnabled: () => true,
    listObjects: prefix => [...bucket.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })),
    putObject(key, bytes) {
      if (key.endsWith('.zip')) uploads++
      bucket.set(key, bytes)
    },
    deleteObjects: keys => keys.forEach(k => bucket.delete(k)),
  }
  const run = () => createDatabaseBackupSnapshot({ customDir, storageAdapter })
  const { skillBackup } = await run()
  assert.deepEqual(skillBackup.keys.map(key => bucket.get(key).toString()), ['4', '3', '2'])
  assert.deepEqual(skillBackup.keys, [...skillBackup.keys].sort().reverse())
  assert.deepEqual(skillBackup.removedKeys, [old])
  assert.equal(bucket.has(old), false)
  assert.equal(bucket.get('backups/skills/demo/readme.txt'), '保留')
  await run()
  assert.equal(uploads, 3)
  await writeFile(join(root, 'demo.zip'), '5')
  storageAdapter.putObject = () => { throw new Error('上传失败') }
  await assert.rejects(run, /上传失败/)
  assert.ok(skillBackup.keys.every(k => bucket.has(k)))
})
