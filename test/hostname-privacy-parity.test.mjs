// hostname-privacy-parity.test.mjs — 主仓 src/peer/invite.ts 与 gateway-server/src/http/hostname.ts
// 的 isLoopbackOrPrivateHostname 必须对同一组主机名给出相同结果。
// 两个包不能直接共享代码，所以用比对测试钉住；此前 invite.ts 不去掉 IPv6 方括号，
// URL.hostname 形式的 [::1]、[fd00::1] 会被主仓判成公网。
// 直接 import .ts 源文件（Node 24 类型剥离），不依赖 gateway-server/dist 是否已构建。
import assert from 'node:assert/strict'
import test from 'node:test'
import { isLoopbackOrPrivateHostname as mainImpl } from '../src/peer/invite.ts'
import { isLoopbackOrPrivateHostname as gatewayImpl } from '../gateway-server/src/http/hostname.ts'

const SAMPLES = [
  // 带方括号的 IPv6（Node 的 URL.hostname 形式）
  '[::1]', '[::1', '[fd00::1]', '[fe80::1]', '[FC00::1]', '[2001:db8::1]', '[::ffff:127.0.0.1]', '[]',
  // 不带方括号的 IPv6
  '::1', '::1]', 'fd00::1', 'fc00::1', 'fe80::1', 'FD12:3456::1', '2001:db8::1', '::',
  // 名字与后缀
  'localhost', 'LOCALHOST', 'LocalHost', 'nas.local', 'router.lan', 'NAS.LOCAL', 'example.com', 'localhost.example.com', 'mylocal',
  // IPv4 各段与边界
  '127.0.0.1', '127.255.255.255', '10.0.0.1', '192.168.1.1', '172.16.0.1', '172.31.255.255', '172.15.0.1', '172.32.0.1',
  '169.254.1.1', '100.64.0.1', '100.127.255.255', '100.63.255.255', '100.128.0.1', '8.8.8.8', '1.1.1.1',
  '256.0.0.1', '10.256.0.1', '192.168.1', '192.168.1.1.1',
  // 按决定保留的前缀行为：这些域名仍被判为内网，两边必须一致
  'fdsa.example.com', 'fcbarcelona.com', 'fe80', 'fd',
  '', '[', ']',
]

test('main repo and gateway-server agree on loopback/private hostname classification', () => {
  const mismatches = []
  for (const host of SAMPLES) {
    const a = mainImpl(host)
    const b = gatewayImpl(host)
    if (a !== b) mismatches.push(JSON.stringify(host) + ': src/peer/invite.ts=' + a + ', gateway-server/src/http/hostname.ts=' + b)
  }
  assert.deepEqual(mismatches, [], 'isLoopbackOrPrivateHostname 两边结果不一致：\n  ' + mismatches.join('\n  '))
})

test('bracketed IPv6 literals are classified like their bare form, and the prefix behavior is unchanged', () => {
  for (const impl of [mainImpl, gatewayImpl]) {
    for (const bare of ['::1', 'fd00::1', 'fe80::1', '2001:db8::1']) {
      assert.equal(impl('[' + bare + ']'), impl(bare), 'bracketed ' + bare)
    }
    assert.equal(impl('[::1]'), true)
    assert.equal(impl('[fd00::1]'), true)
    assert.equal(impl('[2001:db8::1]'), false)
    // Kyomio 决定：IPv6 前缀判断不收紧，这类域名保持判为内网
    assert.equal(impl('fdsa.example.com'), true)
    assert.equal(impl('fcbarcelona.com'), true)
  }
})
