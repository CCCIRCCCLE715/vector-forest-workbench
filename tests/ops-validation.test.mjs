import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attendanceInterval } from '../team-ops-time.mjs'
import { todayDate } from '../src/model.js'

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-ops-validation-'))
process.env.VERCEL = '0'
process.env.WORKBENCH_DATA = tempDir
const { addAttendance, addExpense, deleteExpense, readTeamOps } = await import('../team-ops.mjs')
const { kvWriteRawPayload } = await import('../db.mjs')
test.after(() => rm(tempDir, { recursive: true, force: true }))

const actor = { id: 'ops-test', name: '测试员' }
const shift = { reportType: '工作日加班', startDate: '2026-12-14', startTime: '19:00', endTime: '20:10', hours: 1.17 }
const invoice = {
  mode: 'invoice', item: '测试发票', purpose: '报销测试', amount: '42.30',
  fileDataUrl: 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4\n%%EOF').toString('base64'),
}

test('时长保留两位小数，允许非整刻、跨天及扣除休息的上报', async () => {
  assert.equal(attendanceInterval(shift.startDate, shift.startTime, shift.startDate, shift.endTime).hours, 1.17)
  const { attendance } = await addAttendance(shift, actor)
  assert.equal(attendance[0].hours, 1.17)
  assert.equal(attendance[0].endDate, shift.startDate)
  assert.equal(attendanceInterval('2028-02-28', '23:50', '2028-02-29', '01:00').hours, 1.17)
  const { attendance: overnight } = await addAttendance({
    ...shift, reportType: '调休', startDate: '2028-02-28', startTime: '23:50', endDate: '2028-02-29', endTime: '01:00', hours: 1,
  }, actor)
  assert.equal(overnight[0].hours, 1)
  assert.equal(overnight[0].kind, '休假')
  assert.equal(overnight[0].status, '待确认')
})

test('无效日期、时分、超出时间区间或四舍五入后为零的上报不写入', async () => {
  const before = await readTeamOps()
  for (const patch of [
    { startDate: '2026-02-29' }, { endDate: '2026-12-32' }, { startTime: '18:99' },
    { endTime: '24:00' }, { endDate: '2026-12-13' }, { endTime: '19:00' }, { hours: 4 }, { hours: 0.001 },
  ]) {
    await assert.rejects(addAttendance({ ...shift, ...patch }, actor), { status: 400 })
  }
  assert.deepEqual(await readTeamOps(), before)
})

test('报销金额选填，消费日期按北京时间默认，删除时同步清理附件', async () => {
  for (const [amount, expected] of [['', null], ['0', 0], ['42.30', 42.3]]) {
    const { expenses } = await addExpense({ ...invoice, amount }, actor)
    assert.equal(expenses[0].amount, expected)
    assert.equal(expenses[0].date, todayDate())
    assert.equal(expenses[0].attachment.mime, 'application/pdf')
    await deleteExpense({ id: expenses[0].id })
    assert.deepEqual(await readdir(join(tempDir, 'ops-files')), [])
  }
})

test('无效金额、日期、损坏的附件或用 PDF 代替交易截图时拒绝提交', async () => {
  const before = await readTeamOps()
  for (const patch of [
    { amount: '无效' }, { amount: -1 }, { amount: 10000001 }, { date: '2026-02-29' },
    { fileDataUrl: 'not a file' }, { fileDataUrl: 'data:image/png;base64,@@@' },
    { fileDataUrl: 'data:image/png;base64,' }, { mode: 'no-invoice' },
  ]) {
    await assert.rejects(addExpense({ ...invoice, ...patch }, actor), { status: 400 })
  }
  assert.deepEqual(await readTeamOps(), before)
})

test('报销记录不能保存时清理本次上传的附件', async () => {
  kvWriteRawPayload('team-ops.json', '{', tempDir)
  await assert.rejects(addExpense(invoice, actor), SyntaxError)
  assert.deepEqual(await readdir(join(tempDir, 'ops-files')), [])
})
