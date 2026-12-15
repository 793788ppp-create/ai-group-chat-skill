#!/usr/bin/env node
// 打包外壳为可单独分发的目录（dist/，不进版本库）：
// - dist/dsh-ai-group-chat/：DSH 插件 + core 副本（import 改写为 ./core）
// - dist/pwa/：手机 PWA + core 副本（import 改写为 ./core），可直接静态托管
// 源码里始终只有一份 core；副本只在打包时生成，避免双份漂移。
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
rmSync(dist, { recursive: true, force: true })

function rewrite(dir, pairs) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) { rewrite(path, pairs); continue }
    if (!/\.(js|mjs|html|json|md)$/.test(name)) continue
    let text = readFileSync(path, 'utf8')
    for (const [from, to] of pairs) text = text.split(from).join(to)
    writeFileSync(path, text)
  }
}

// DSH 插件包
const pluginOut = join(dist, 'dsh-ai-group-chat')
mkdirSync(pluginOut, { recursive: true })
for (const f of ['index.js', 'client.js', 'cordis.patch.yml', 'package.json', 'README.md']) {
  cpSync(join(root, 'plugin', f), join(pluginOut, f))
}
cpSync(join(root, 'core', 'src'), join(pluginOut, 'core', 'src'), { recursive: true })
rewrite(pluginOut, [['../core/src/', './core/src/']])

// PWA 包
const pwaOut = join(dist, 'pwa')
cpSync(join(root, 'shells', 'pwa'), pwaOut, {
  recursive: true,
  filter: (src) => !src.includes(`${join('shells', 'pwa', 'test')}`),
})
cpSync(join(root, 'core', 'src'), join(pwaOut, 'core', 'src'), { recursive: true })
rewrite(pwaOut, [['../../core/src/', './core/src/']])

console.log('打包完成：dist/dsh-ai-group-chat/ 与 dist/pwa/（含 core 副本）')
