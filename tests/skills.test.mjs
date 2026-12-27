import './team-fixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { lstat, readdir, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('内容工具 Skill 库：四大分类、仅管理员维护、完整包拉取、本机同步与实时联动', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-skills-'))
  process.env.WORKBENCH_DATA = directory
  process.env.WORKBENCH_SKIP_AI_CLI = '1'
  const localCodexDir = join(directory, 'local-codex-skills')
  const localGeminiDir = join(directory, 'local-gemini-skills')
  await mkdir(localGeminiDir, { recursive: true })

  const { api } = await import('../server.mjs')
  const {
    createZipBuffer, getActiveSkillEntryText, getActiveSkillMarkdown,
    parseGithubRepoUrl, parseSkillFrontmatter, parseZipBuffer,
  } = await import('../skills.mjs')

  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })

  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/workbench'

  async function post(action, input = {}, cookie = '') {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ action, input }),
    })
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }

  async function get(query, cookie = '') {
    const res = await fetch(endpoint + query, { headers: { cookie } })
    return { status: res.status, data: await res.json() }
  }

  await t.test('未登录访客无法访问或上传 Skill', async () => {
    assert.equal((await get('?skills=1')).status, 401)
    const up = await fetch(endpoint + '?skillPackage=1&name=test.zip', { method: 'PUT', body: 'abc' })
    assert.equal(up.status, 401)
    assert.equal((await post('skills.save', { name: 'x' })).status, 401)
    assert.equal((await post('skills.delete', { id: 'x' })).status, 401)
  })

  // member1 是管理员（WORKBENCH_TEAM_ACCOUNTS 首位），member2 是普通成员
  const adminSignIn = await post('account.signIn', { email: 'member1@example.org', password: 'member-test-pass' })
  assert.equal(adminSignIn.status, 200)
  const adminCookie = adminSignIn.cookie

  const memberSignIn = await post('account.signIn', { email: 'member2@example.org', password: 'member-test-pass' })
  assert.equal(memberSignIn.status, 200)
  const memberCookie = memberSignIn.cookie

  await t.test('四大阶段分类初始化与团队全员平级权限（G1）：所有登录成员平级可用', async () => {
    const visit = await post('activity.visit', { route: 'skills' }, adminCookie)
    assert.equal(visit.status, 200)

    const adminView = await get('?skills=1&summary=1', adminCookie)
    assert.equal(adminView.status, 200)
    assert.equal(adminView.data.canManage, true)
    assert.ok(adminView.data.items.length >= 9)

    for (const item of adminView.data.items) {
      assert.ok(['planning', 'production', 'operations', 'general'].includes(item.category), item.slug)
      assert.doesNotMatch(item.name, /^黄白/, `${item.slug} 名称不应带“黄白”前缀`)
      assert.ok(item.versionHash)
      assert.equal(item.skillMarkdown, undefined) // summary=1 轻量返回不含正文
    }
    const rank = { planning: 0, production: 1, operations: 2, general: 3 }
    const catRanks = adminView.data.items.map(i => rank[i.category])
    assert.deepEqual(catRanks, [...catRanks].sort((a, b) => a - b), '列表应严格按 策划→制作→运营→通用 类型顺序排列')

    // sinceRevision 未变化时返回轻量 unchanged
    const unchangedRes = await get(`?skills=1&summary=1&sinceRevision=${adminView.data.revision}`, adminCookie)
    assert.equal(unchangedRes.data.unchanged, true)

    // 普通团队成员登录同样平级拥有操作权限
    const memberView = await get('?skills=1&summary=1', memberCookie)
    assert.equal(memberView.status, 200)
    assert.equal(memberView.data.canManage, true)
  })

  await t.test('YAML 与 GitHub 地址边界解析：支持换行缩进、空行多段、中文子目录与非代码页拦截', () => {
    const parsedFm = parseSkillFrontmatter([
      '---',
      'name: test-yaml',
      'description:',
      '  第一段说明文字',
      '',
      '  第二段补充文字',
      '---',
      '# 标题',
      '',
      '```bash',
      'npm install',
      '```',
      '',
      '精准校对字幕',
    ].join('\n'))
    assert.equal(parsedFm.frontmatterDescription, '第一段说明文字 第二段补充文字')
    assert.equal(parsedFm.firstParagraph, '精准校对字幕')

    const cnUrl = parseGithubRepoUrl('https://github.com/huangbai-AI/skills/tree/main/%E7%AD%96%E5%88%92/写稿%20v2')
    assert.equal(cnUrl.subpath, '策划/写稿 v2')

    const sshUrl = parseGithubRepoUrl('git@github.com:huangbai-AI/huangbai-script.git')
    assert.equal(sshUrl.canonicalUrl, 'https://github.com/huangbai-AI/huangbai-script')

    assert.throws(() => parseGithubRepoUrl('https://github.com/huangbai-AI/huangbai-script/issues/1'), /不支持 issues/)
  })

  await t.test('上传安全校验：拦截无 SKILL.md 杂物包与多目录混装，自动过滤 .env 私密文件并保留脚本权限', async () => {
    // 无 SKILL.md 的普通包必须拦截
    const invalidZip = createZipBuffer([
      { path: 'README.md', data: Buffer.from('# 普通项目\n', 'utf8') },
      { path: 'index.js', data: Buffer.from('console.log(1)\n', 'utf8') },
    ])
    const badRes = await fetch(endpoint + '?skillPackage=1&name=random.zip', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: invalidZip,
    })
    assert.equal(badRes.status, 400)
    assert.match((await badRes.json()).error, /SKILL\.md/)

    // 多个独立 Skill 目录混在一个包里必须拦截
    const multiZip = createZipBuffer([
      { path: 'skill-a/SKILL.md', data: Buffer.from('# Skill A\n', 'utf8') },
      { path: 'skill-b/SKILL.md', data: Buffer.from('# Skill B\n', 'utf8') },
    ])
    const multiRes = await fetch(endpoint + '?skillPackage=1&name=multi.zip', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: multiZip,
    })
    assert.equal(multiRes.status, 400)
    assert.match((await multiRes.json()).error, /多个独立的 Skill 目录/)

    // 含 .env / 私钥的包自动剔除敏感文件，保留 .env.example
    const withSecrets = createZipBuffer([
      { path: 'demo/SKILL.md', data: Buffer.from('---\nname: secret-filter-test\ndescription: 测试剔除敏感文件\n---\n# 隐私过滤测试\n', 'utf8') },
      { path: 'demo/.env', data: Buffer.from('OPENAI_API_KEY=sk-secret\n', 'utf8') },
      { path: 'demo/.env.local', data: Buffer.from('TOKEN=123\n', 'utf8') },
      { path: 'demo/cert.pem', data: Buffer.from('PRIVATE KEY\n', 'utf8') },
      { path: 'demo/.env.example', data: Buffer.from('OPENAI_API_KEY=\n', 'utf8') },
      { path: 'demo/scripts/run.sh', data: Buffer.from('#!/bin/sh\necho ok\n', 'utf8') },
    ])
    const stageRes = await fetch(endpoint + '?skillPackage=1&name=demo.zip', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: withSecrets,
    })
    assert.equal(stageRes.status, 201)
    const staged = await stageRes.json()
    assert.equal(staged.filteredCount, 3)
    assert.deepEqual(staged.files.sort(), ['.env.example', 'SKILL.md', 'scripts/run.sh'])

    // 主动取消暂存文件清理
    const discard = await post('skills.discardStage', { packageToken: staged.packageToken }, adminCookie)
    assert.equal(discard.status, 200)
    const expiredSave = await post('skills.save', { packageToken: staged.packageToken }, adminCookie)
    assert.equal(expiredSave.status, 400)
  })

  let customSkillId = ''
  let customCreatedAt = ''

  await t.test('上传中文与完整指令：不截断长 SKILL.md、防重名、无改动不刷日期、下载 UTF-8 文件名并同步到本机', async () => {
    const longBody = '这是一段完整的技能操作步骤说明。\n'.repeat(1800) // > 28,000 chars (exceeds old 24,000 limit)
    const zip = createZipBuffer([
      {
        path: '字幕精修/SKILL.md',
        data: Buffer.from([
          '---',
          'description: 自动校对视频口播字幕错别字、AI 专有名词与断句长度，导出标准 SRT 字幕文件。 Use when user asks to fix subtitles.',
          '---',
          '',
          '# 字幕精修助手',
          '',
          longBody,
        ].join('\n'), 'utf8'),
      },
      {
        path: '字幕精修/scripts/polish.sh',
        data: Buffer.from('#!/bin/sh\necho "ok"\n', 'utf8'),
      },
    ])

    const stageRes = await fetch(endpoint + '?skillPackage=1&name=' + encodeURIComponent('字幕精修.zip'), {
      method: 'PUT',
      headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' },
      body: zip,
    })
    assert.equal(stageRes.status, 201)
    const staged = await stageRes.json()

    const saveRes = await post('skills.save', {
      packageToken: staged.packageToken,
      category: 'production',
      description: '',
    }, adminCookie)
    assert.equal(saveRes.status, 200)
    const saved = saveRes.data.saved
    customSkillId = saved.id
    customCreatedAt = saved.createdAt

    assert.equal(saved.name, '字幕精修助手')
    assert.equal(saved.slug, '字幕精修')
    assert.equal(saved.category, 'production')
    assert.equal(saved.descriptionSource, 'doc')
    assert.ok(saved.skillMarkdown.length > 28000, '长 SKILL.md 不应被 24000 字截断')

    // 重复上传同名 Skill 默认返回 409 SKILL_EXISTS 防止制造重复项
    const dupStageRes = await fetch(endpoint + '?skillPackage=1&name=dup.md', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: '# 字幕精修助手\n\n重复内容\n',
    })
    const dupStaged = await dupStageRes.json()
    const dupSave = await post('skills.save', { packageToken: dupStaged.packageToken }, adminCookie)
    assert.equal(dupSave.status, 409)
    assert.equal(dupSave.data.code, 'SKILL_EXISTS')
    assert.equal(dupSave.data.existingSkill.id, customSkillId)
    await post('skills.discardStage', { packageToken: dupStaged.packageToken }, adminCookie)

    // 什么都没改直接提交更新：不应刷新 updatedAt
    await new Promise(r => setTimeout(r, 20))
    const noopUpdate = await post('skills.save', {
      id: customSkillId,
      name: saved.name,
      category: saved.category,
      description: saved.description,
      keepDescription: true,
    }, adminCookie)
    assert.equal(noopUpdate.status, 200)
    assert.equal(noopUpdate.data.unchanged, true)
    assert.equal(noopUpdate.data.saved.updatedAt, customCreatedAt)

    // 下载中文 slug 包：应包含 UTF-8 filename*，不会只剩 ----.zip，且包内目录与 slug 一致
    const dlRes = await fetch(`${endpoint}?skillDownload=${encodeURIComponent(saved.id)}`, { headers: { cookie: memberCookie } })
    assert.equal(dlRes.status, 200)
    const disp = dlRes.headers.get('content-disposition') || ''
    assert.match(disp, /filename\*=UTF-8''%E5%AD%97%E5%B9%95%E7%B2%BE%E4%BF%AE\.zip/)
    const entries = parseZipBuffer(Buffer.from(await dlRes.arrayBuffer()))
    assert.deepEqual(entries.map(e => e.path).sort(), [
      '字幕精修/SKILL.md',
      '字幕精修/scripts/polish.sh',
    ])

    // 测试本机目录对比与一键同步：同步后生成 .codex/skills/字幕精修 与 .gemini/skills/字幕精修 软链，且脚本具备可执行权限
    const beforeLocal = await post('skills.localBridge', { op: 'list' }, memberCookie)
    assert.equal(beforeLocal.data.skills['字幕精修'], undefined)

    const syncRes = await post('skills.localBridge', { op: 'syncById', id: customSkillId, slug: '字幕精修' }, memberCookie)
    assert.equal(syncRes.status, 200)
    assert.equal(syncRes.data.contentHash, saved.contentHash)

    const afterLocal = await post('skills.localBridge', { op: 'list' }, memberCookie)
    assert.equal(afterLocal.data.skills['字幕精修'].contentHash, saved.contentHash)

    const scriptStat = await stat(join(localCodexDir, '字幕精修', 'scripts', 'polish.sh'))
    assert.ok((scriptStat.mode & 0o111) !== 0, '同步到本机后脚本应保留可执行权限')
    const geminiLink = await lstat(join(localGeminiDir, '字幕精修'))
    assert.ok(geminiLink.isSymbolicLink(), '应自动在 gemini skills 建立软链接')
  })

  await t.test('内置 Skill 完整包拉取、GitHub 远端新提交检测、解除仓库关联与在线写稿/封面实时联动', async () => {
    const realFetch = globalThis.fetch
    let remoteCommit = '1111111222222233333334444444555555566666'
    let scriptDocContent = '---\nname: huangbai-script\ndescription: v1 线上写稿规范\n---\n# 黄白写稿\n\n第一版完整写稿指令。\n'

    const buildMockScriptRepoZip = () => createZipBuffer([
      { path: 'huangbai-script-main/SKILL.md', data: Buffer.from(scriptDocContent, 'utf8') },
      { path: 'huangbai-script-main/references/style-guide.md', data: Buffer.from('# 风格指南 v1\n', 'utf8') },
      { path: 'huangbai-script-main/references/examples.md', data: Buffer.from('# 案例参考\n', 'utf8') },
    ])

    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (target === 'https://github.com/huangbai-AI/huangbai-script.git/info/refs?service=git-upload-pack') {
        const body = `001e# service=git-upload-pack\n00000060${remoteCommit} HEAD\0symref=HEAD:refs/heads/main\n003f${remoteCommit} refs/heads/main\n0000`
        return new Response(body, { status: 200 })
      }
      if (target === 'https://codeload.github.com/huangbai-AI/huangbai-script/zip/main') {
        return new Response(buildMockScriptRepoZip(), { status: 200, headers: { 'Content-Type': 'application/zip' } })
      }
      if (/github\.com|codeload\.github\.com|api\.github\.com/.test(target)) {
        return new Response('offline mock', { status: 503 })
      }
      return realFetch(url, init)
    }

    try {
      // 1. 内置 Skill 首次下载：应自动从 GitHub 拉取包含 references 的完整 3 文件包，而不是单文件空壳
      const builtinDl = await realFetch(`${endpoint}?skillDownload=builtin-huangbai-script`, {
        headers: { cookie: memberCookie },
      })
      assert.equal(builtinDl.status, 200)
      const builtinEntries = parseZipBuffer(Buffer.from(await builtinDl.arrayBuffer()))
      assert.deepEqual(builtinEntries.map(e => e.path).sort(), [
        'huangbai-script/SKILL.md',
        'huangbai-script/references/examples.md',
        'huangbai-script/references/style-guide.md',
      ])

      // 2. 模拟黄白向 GitHub 推送了新 commit，触发 checkGithub 自动更新云端并联动写稿模块
      remoteCommit = '9999999888888877777776666666555555544444'
      scriptDocContent = '---\nname: huangbai-script\ndescription: v2 最新 GitHub 写稿规范\n---\n# 黄白写稿\n\n第二版实时联动写稿指令。\n'

      const ghCheck = await post('skills.checkGithub', {}, adminCookie)
      assert.equal(ghCheck.status, 200)
      assert.ok(ghCheck.data.updatedNames.includes('写稿'))
      const updatedScript = ghCheck.data.items.find(i => i.id === 'builtin-huangbai-script')
      assert.equal(updatedScript.githubCommit, '9999999')

      // 写稿与在线包文件读取应立即拿到最新 v2 内容
      const liveMd = await getActiveSkillMarkdown('huangbai-script')
      assert.match(liveMd, /第二版实时联动写稿指令/)
      const liveRef = await getActiveSkillEntryText('huangbai-script', 'references/style-guide.md')
      assert.match(liveRef, /风格指南 v1/)
    } finally {
      globalThis.fetch = realFetch
    }

    // 3. 测试关联 GitHub 后通过 clearGithub 彻底解除仓库地址，以及本地包覆盖清空旧 commit
    const bindRes = await post('skills.save', {
      id: customSkillId,
      name: '字幕精修助手',
      githubUrl: 'https://github.com/huangbai-AI/subtitle-polisher',
    }, adminCookie)
    assert.equal(bindRes.data.saved.githubUrl, 'https://github.com/huangbai-AI/subtitle-polisher')

    const clearRes = await post('skills.save', {
      id: customSkillId,
      name: '字幕精修助手',
      clearGithub: true,
    }, memberCookie)
    assert.equal(clearRes.data.saved.githubUrl, '')
    assert.equal(clearRes.data.saved.githubCommit, '')

    // 4. 多人同时编辑并发冲突保护：携带旧的 expectedUpdatedAt 保存会被 409 拦截防止互相覆盖
    const staleRes = await post('skills.save', {
      id: customSkillId,
      name: '并发旧稿覆盖',
      expectedUpdatedAt: customCreatedAt,
    }, adminCookie)
    assert.equal(staleRes.status, 409)
    assert.match(staleRes.data.error, /已被其他成员更新/)
  })

  await t.test('连续更新同一技能，保留当前及前两个安装包', async () => {
    for (let v = 1; v <= 4; v++) {
      const body = createZipBuffer([{ path: '字幕精修/SKILL.md', data: Buffer.from('# 字幕精修助手\n版本' + v) }])
      const staged = await fetch(endpoint + '?skillPackage=1&name=test.zip', {
        method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body,
      })
      assert.equal(staged.status, 201)
      const res = await post('skills.save', { id: customSkillId, packageToken: (await staged.json()).packageToken }, adminCookie)
      assert.equal(res.status, 200)
    }
    const root = join(directory, 'skill-packages')
    const folder = join(root, 'versions', customSkillId)
    const names = (await readdir(folder)).sort()
    assert.equal(names.length, 2)
    const paths = [...names.map(name => join(folder, name)), join(root, customSkillId + '.zip')]
    for (const [i, path] of paths.entries()) {
      const entries = parseZipBuffer(await readFile(path))
      assert.match(entries.find(file => file.path.endsWith('SKILL.md')).data.toString(), new RegExp('版本' + (i+2)))
    }
  })

  await t.test('删除与恢复内置：删除自定义彻底移除，删除内置不会自动复活但管理员可一键恢复', async () => {
    const delCustom = await post('skills.delete', { id: customSkillId }, adminCookie)
    assert.equal(delCustom.status, 200)
    assert.ok(!delCustom.data.items.some(item => item.id === customSkillId))

    const dlGone = await fetch(`${endpoint}?skillDownload=${encodeURIComponent(customSkillId)}`, { headers: { cookie: adminCookie } })
    assert.equal(dlGone.status, 404)

    const delBuiltin = await post('skills.delete', { id: 'builtin-video-collect' }, adminCookie)
    assert.equal(delBuiltin.status, 200)
    assert.equal(delBuiltin.data.deletedBuiltinCount, 1)
    assert.ok(!delBuiltin.data.items.some(item => item.id === 'builtin-video-collect'))

    const reload = await get('?skills=1&summary=1', adminCookie)
    assert.ok(!reload.data.items.some(item => item.id === 'builtin-video-collect'))

    const restored = await post('skills.restoreBuiltins', {}, adminCookie)
    assert.equal(restored.status, 200)
    assert.equal(restored.data.restored, 1)
    assert.ok(restored.data.items.some(item => item.id === 'builtin-video-collect'))
  })

  await t.test('旧前缀重名拦截、内置仅改脚本保持简洁摘要、小写 skill.md 哈希一致与空白 versionHash 防护', async () => {
    // 1. 新建上传手填旧前缀名称“黄白写稿”，应命中与“写稿”的 409 重名保护
    const dupZip = createZipBuffer([{ path: 'other-script-slug/SKILL.md', data: Buffer.from('# 测试脚本\n说明内容超过十二个字用于测试') }])
    const stagedDup = await fetch(endpoint + '?skillPackage=1&name=other.zip', {
      method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: dupZip,
    })
    assert.equal(stagedDup.status, 201)
    const dupToken = (await stagedDup.json()).packageToken
    const dupSave = await post('skills.save', { name: '黄白写稿', packageToken: dupToken }, adminCookie)
    assert.equal(dupSave.status, 409)
    assert.equal(dupSave.data.code, 'SKILL_EXISTS')
    await post('skills.discardStage', { packageToken: dupToken }, adminCookie)

    // 2. 内置 Skill（如封面设计与文案）仅更新附属脚本、未改 SKILL.md 用途时，keepDescription 保持 builtin 摘要来源
    const listBefore = await get('?skills=1', adminCookie)
    const coverBuiltin = listBefore.data.items.find(i => i.id === 'builtin-huangbai-cover-and-copy')
    assert.equal(coverBuiltin.descriptionSource, 'builtin')
    const sameMdNewScriptZip = createZipBuffer([
      { path: 'huangbai-cover-and-copy/SKILL.md', data: Buffer.from(coverBuiltin.skillMarkdown, 'utf8') },
      { path: 'huangbai-cover-and-copy/scripts/extra.py', data: Buffer.from('print("v2")\n', 'utf8') },
    ])
    const stagedCover = await fetch(endpoint + '?skillPackage=1&name=cover.zip', {
      method: 'PUT', headers: { cookie: adminCookie, 'Content-Type': 'application/octet-stream' }, body: sameMdNewScriptZip,
    })
    const coverSave = await post('skills.save', {
      id: coverBuiltin.id,
      name: coverBuiltin.name,
      category: coverBuiltin.category,
      description: '',
      keepDescription: true,
      packageToken: (await stagedCover.json()).packageToken,
    }, adminCookie)
    assert.equal(coverSave.status, 200)
    assert.equal(coverSave.data.saved.descriptionSource, 'builtin')

    // 3. 本地目录仅含小写 skill.md 时，list 与 packLocal 的 contentHash 完全一致，且 markSynced 忽略纯空白 versionHash
    const lowerDir = join(localCodexDir, 'lower-case-skill')
    await mkdir(lowerDir, { recursive: true })
    await writeFile(join(lowerDir, 'skill.md'), '---\nname: lower-case-skill\ndescription: 小写文件名一致性验证\n---\n# 小写技能\n')
    const listLower = await post('skills.localBridge', { op: 'list' }, adminCookie)
    const packLower = await post('skills.localBridge', { op: 'packLocal', slug: 'lower-case-skill' }, adminCookie)
    assert.equal(listLower.data.skills['lower-case-skill'].contentHash, packLower.data.contentHash)

    const markBlank = await post('skills.localBridge', { op: 'markSynced', slug: 'lower-case-skill', versionHash: '   ' }, adminCookie)
    assert.equal(markBlank.status, 200)
    assert.equal(markBlank.data.syncedHash, packLower.data.contentHash)
  })
})
