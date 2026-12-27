export class InputError extends Error {}

export function couponInput({ name, stock } = {}) {
  if (typeof name !== 'string' || name.trim() === '') throw new InputError('name 不能为空')
  if (!Number.isInteger(stock) || stock < 0) throw new InputError('stock 必须是非负整数')
  return { name: name.trim(), stock }
}

export function memberInput({ memberId } = {}) {
  if (typeof memberId !== 'string' || memberId.trim() === '') throw new InputError('memberId 不能为空')
  return memberId.trim()
}

export function claimsInput(params) {
  const values = params.getAll('memberId')
  if (values.length > 1) throw new InputError('memberId 不可重复')
  const memberId = memberInput({ memberId: values[0] })
  if (memberId.includes('\0')) throw new InputError('memberId 不可包含 NUL 字符')
  return memberId
}

export function listInput(params) {
  function single(key, fallback) {
    const values = params.getAll(key)
    if (values.length > 1) throw new InputError(`${key} 不可重复`)
    return values[0] ?? fallback
  }

  function integer(key, fallback, max) {
    const value = single(key, fallback)
    if (!/^[1-9][0-9]*$/.test(value) || Number(value) > max) {
      throw new InputError(`${key} 必须是 1 到 ${max} 的十进制整数`)
    }
    return Number(value)
  }

  const available = single('available', 'false')
  if (available !== 'true' && available !== 'false') throw new InputError('available 必须是 true 或 false')
  return {
    page: integer('page', '1', 1000000),
    pageSize: integer('pageSize', '20', 100),
    available: available === 'true'
  }
}
