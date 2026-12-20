export function isCalendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/

// 表单按北京时间填写，不受设备所在地的时区和夏令时影响。
export function attendanceInterval(startDate, startTime, endDate, endTime) {
  if (!isCalendarDate(startDate)) return { error: '请选择有效的开始日期' }
  if (!clockTime.test(startTime)) return { error: '请选择有效的开始时间（时:分）' }
  if (!isCalendarDate(endDate)) return { error: '请选择有效的结束日期' }
  if (endDate < startDate) return { error: '结束日期不能早于开始日期' }
  if (!clockTime.test(endTime)) return { error: '请选择有效的结束时间（时:分）' }
  const start = Date.parse(`${startDate}T${startTime}:00+08:00`)
  const end = Date.parse(`${endDate}T${endTime}:00+08:00`)
  if (end <= start) return { error: '结束时间应晚于开始时间' }
  return { hours: Math.round((end - start) / 36000) / 100 }
}
