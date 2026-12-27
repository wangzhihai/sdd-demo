import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claimsInput, couponInput, InputError, listInput, memberInput } from '../../src/validate.mjs'

test('接受合法的优惠券，并去掉名称两端空格', () => {
  assert.deepEqual(couponInput({ name: ' 满减 ', stock: 0 }), { name: '满减', stock: 0 })
})

test('拒绝空名称、负数与非整数库存', () => {
  for (const input of [undefined, { name: ' ', stock: 1 }, { name: 'a', stock: -1 }, { name: 'a', stock: 1.5 }, { name: 'a', stock: '1' }]) {
    assert.throws(() => couponInput(input), InputError)
  }
})

test('拒绝空会员号', () => {
  assert.throws(() => memberInput({ memberId: '' }), InputError)
  assert.equal(memberInput({ memberId: ' m1 ' }), 'm1')
})

test('列表参数仅在缺省时使用默认值，显式 false 不筛选', () => {
  const defaults = { page: 1, pageSize: 20, available: false }
  assert.deepEqual(listInput(new URLSearchParams()), defaults)
  assert.deepEqual(listInput(new URLSearchParams('available=false')), defaults)
  for (const key of ['page', 'pageSize', 'available']) {
    for (const value of ['', ' ', '1\n']) {
      assert.throws(() => listInput(new URLSearchParams({ [key]: value })),
        error => error instanceof InputError && error.message.includes(key))
    }
  }
})

test('查询会员号去掉首尾空白，保留大小写和内部空格', () => {
  assert.equal(claimsInput(new URLSearchParams({ memberId: '  Ab 李  ' })), 'Ab 李')
})

test('查询拒绝缺失、空白、重复和含 NUL 的会员号，原领取校验保持不变', () => {
  for (const query of ['', 'memberId=', 'memberId=+', 'memberId=a&memberId=a', 'memberId=a%00b']) {
    assert.throws(() => claimsInput(new URLSearchParams(query)),
      error => error instanceof InputError && error.message.includes('memberId'))
  }
  assert.equal(memberInput({ memberId: 'a\0b' }), 'a\0b')
})
