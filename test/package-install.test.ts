import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'

test('发布包必须包含 bundle patch 声明引用的 overlay 文件', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    readonly files?: readonly string[]
    readonly dsh?: { readonly bundle?: { readonly patch?: string } }
  }
  const patch = pkg.dsh?.bundle?.patch
  assert.equal(patch, './cordis.patch.yml')
  assert.ok(existsSync(new URL('../cordis.patch.yml', import.meta.url)), 'cordis.patch.yml 必须存在于仓库根目录')
  assert.ok(pkg.files?.includes('cordis.patch.yml'), 'package.json files 必须包含 cordis.patch.yml，否则 tarball 安装时 overlay ENOENT')
})

test('peer range 覆盖当前 0.3.0-rc 宿主且不越过 0.3.x 边界', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    readonly peerDependencies: Record<string, string>
  }
  for (const [name, range] of Object.entries(pkg.peerDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    assert.match(range, /<0\.3\.1$/, `${name} 应允许当前 0.3.0-rc 宿主且不超过 0.3.x`)
  }
})

test('bundle patch 安装后即挂载安全控制面，危险自动化仍默认关闭', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /insert:/)
  assert.match(patch, /id: dsh-long-task-continuity/)
  assert.match(patch, /name: dsh-long-task-continuity/)
  assert.match(patch, /enabled: true/)
  assert.match(patch, /registerTools: true/)
  assert.doesNotMatch(patch, /autoRotationEnabled: true/)
  assert.doesNotMatch(patch, /enforceAdmission: true/)
})

