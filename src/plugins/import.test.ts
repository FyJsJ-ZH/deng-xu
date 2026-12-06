import { describe, it, expect } from 'vitest'
import { parsePluginFile, sniffJsonKind } from './import'

/*
  ── 这一组测的是"认错东西"的代价 ──────────────────────────────

  玩家手里只有一个"我下载的文件名"。把预设丢进插件页，如果得到的是
  `Unexpected token o in JSON at position 1`，他会以为整个插件功能是坏的，
  而其实只差"换个页面导入"。

  所以分流逻辑值得单测，而且断言的措辞要能读 —— 断言失败时看到的应该是
  "本来该提示玩家去预设页，结果没有"。
*/

describe('认得出这是什么文件', () => {
  it('酒馆扩展脚本：{type:"script", content:"…"}', () => {
    const text = JSON.stringify({
      type: 'script',
      enabled: true,
      name: '双马尾插件 v5.2.18',
      id: 'x',
      content: '(function(){ const SCRIPT_NAME = "双马尾插件"; })()',
    })
    expect(sniffJsonKind(text)).toBe('script')
    const r = parsePluginFile('双马尾.json', text)
    expect('error' in r).toBe(false)
    if (!('error' in r)) {
      expect(r.kind).toBe('stscript')
      expect(r.name).toBe('双马尾插件 v5.2.18')
      expect(r.code).toContain('SCRIPT_NAME')
    }
  })

  it('酒馆预设：有 prompts / prompt_order —— 分流到预设页，不当插件执行', () => {
    const text = JSON.stringify({ prompts: [{ identifier: 'main', content: '…' }], prompt_order: [] })
    expect(sniffJsonKind(text)).toBe('preset')
    const r = parsePluginFile('猫娘.json', text)
    expect('error' in r).toBe(true)
    if ('error' in r) {
      expect(r.redirectTo).toBe('preset')
      // 文案要说人话：告诉玩家该去哪，而不是只说"不是插件"
      expect(r.error).toContain('预设')
    }
  })

  it('角色卡：spec 是 chara_card_v2 —— 分流到卡片库', () => {
    const text = JSON.stringify({ spec: 'chara_card_v2', data: { name: '某某' } })
    expect(sniffJsonKind(text)).toBe('card')
    const r = parsePluginFile('角色.png.json', text)
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.redirectTo).toBe('card')
  })

  it('世界书：有 entries —— 分流到世界书', () => {
    const text = JSON.stringify({ entries: { 0: { key: ['x'], content: '…' } } })
    expect(sniffJsonKind(text)).toBe('world')
    const r = parsePluginFile('世界书.json', text)
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.redirectTo).toBe('world')
  })

  it('裸 JS：从 IIFE 里读 SCRIPT_NAME / VERSION 当标题', () => {
    const code = `(function(){
      'use strict';
      const SCRIPT_NAME = '测试插件';
      const VERSION = '1.2.3';
    })()`
    const r = parsePluginFile('x.js', code)
    expect('error' in r).toBe(false)
    if (!('error' in r)) {
      expect(r.kind).toBe('js')
      expect(r.name).toBe('测试插件')
      expect(r.version).toBe('1.2.3')
    }
  })

  it('本作自己的导出格式能原样还原', () => {
    const text = JSON.stringify({ dengxuPlugin: 1, name: '我的钩子', version: '0.1', kind: 'hook', code: 'return {}' })
    const r = parsePluginFile('a.dengxu-plugin.json', text)
    expect('error' in r).toBe(false)
    if (!('error' in r)) {
      expect(r.kind).toBe('hook')
      expect(r.name).toBe('我的钩子')
      expect(r.code).toBe('return {}')
    }
  })

  it('空文件与看不懂的东西都给一句人话，不是抛异常', () => {
    expect(parsePluginFile('empty.json', '   ')).toEqual({ error: '文件是空的' })
    const r = parsePluginFile('x.txt', '这是一段散文，不是代码')
    expect('error' in r).toBe(true)
  })
})
