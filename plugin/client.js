// dsh-ai-group-chat 浏览器侧：侧边栏入口 + 群聊页面
// 由 Happy 与 AI 助手奶蛙共同整理。MIT License。
// 页面里填 API 即可用；key 只存本机浏览器 localStorage，不上传。
// 报错处理：单成员失败只标记该成员，不拖垮整页；注册失败降级为控制台警告。
window.__ModuleLoader__.load({
  id: 'dsh-ai-group-chat',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const LS_KEY = 'ai-group-chat-members'

    function loadMembers() {
      try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]') } catch { return [] }
    }
    function saveMembers(v) {
      try { localStorage.setItem(LS_KEY, JSON.stringify(v)) } catch {}
    }

    function Page() {
      const [members, setMembers] = React.useState(loadMembers)
    const [enabled, setEnabled] = React.useState(() => localStorage.getItem('ai-group-chat-enabled') !== '0')
      const [form, setForm] = React.useState({ name: '', baseUrl: '', model: '', key: '' })
      const [topic, setTopic] = React.useState('')
      const [debate, setDebate] = React.useState(false)
      const [showThinking, setShowThinking] = React.useState(false)
      const [lines, setLines] = React.useState([])
      const [busy, setBusy] = React.useState(false)
      const say = (text) => setLines((prev) => [...prev, text])

      const addMember = () => {
        if (!form.name || !form.baseUrl || !form.model || !form.key) return say('⚠️ 四项都要填：名字、接口地址、模型名、API key')
        const next = [...members, { ...form, baseUrl: form.baseUrl.replace(/\/$/, '') }]
        setMembers(next); saveMembers(next)
        setForm({ name: '', baseUrl: '', model: '', key: '' })
        say(`✓ 已添加成员 ${form.name}，建议点「检测 API」验一遍`)
      }
      const removeMember = (i) => {
        const next = members.filter((_, j) => j !== i)
        setMembers(next); saveMembers(next)
      }
      const checkAll = async () => {
        if (!members.length) return say('⚠️ 还没有成员，先添加')
        for (const m of members) {
          const t0 = Date.now()
          try {
            const r = await fetch(m.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + m.key } })
            if (!r.ok) { say(`✗ ${m.name} HTTP ${r.status}（401/403 多半是 key 问题）`); continue }
            const d = await r.json()
            const ids = (d.data || []).map((x) => x.id)
            say(ids.includes(m.model)
              ? `✓ ${m.name} 连通，模型存在，${Date.now() - t0}ms`
              : `✗ ${m.name} 连通但模型 ${m.model} 不在可用列表（共 ${ids.length} 个），改模型名再试`)
          } catch {
            say(`✗ ${m.name} 网络错误：可能是地址写错，或该厂商不允许浏览器直连（跨域），可改用对话里的检测工具`)
          }
        }
      }
      const discuss = async () => {
        if (!members.length) return say('⚠️ 还没有成员，先添加')
        if (!topic.trim()) return say('⚠️ 先输入话题')
        setBusy(true)
        const prior = []
        for (const m of members) {
          const user = debate && prior.length
            ? `话题：${topic}\n\n前面成员的发言：\n${prior.map((p) => `【${p.name}】${p.reply}`).join('\n\n')}\n\n请表态：同意哪点、反驳哪点，给出论据。`
            : topic
          try {
            const r = await fetch(m.baseUrl + '/chat/completions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + m.key },
              body: JSON.stringify({
                model: m.model,
                messages: [
                  { role: 'system', content: '直接回答，不要寒暄，不要复述问题，保持简洁。' },
                  { role: 'user', content: user },
                ],
                max_tokens: 800,
              }),
            })
            if (!r.ok) { say(`✗ ${m.name} 发言失败 HTTP ${r.status}，跳过`); continue }
            const d = await r.json()
            const msg = d.choices?.[0]?.message || {}
            const reply = msg.content || ''
            prior.push({ name: m.name, reply })
            const think = msg.reasoning_content || msg.reasoning || msg.thinking || null
            say(`【${m.name}】${showThinking ? `\n思考：${think || '这条没有思考过程（接口未返回）'}` : ''}\n${reply}`)
          } catch {
            say(`✗ ${m.name} 发言失败：网络错误或跨域限制，跳过，其他成员继续`)
          }
        }
        setBusy(false)
      }

      const input = (key, placeholder, type) => h('input', {
        placeholder, type: type || 'text', value: form[key],
        onChange: (e) => setForm({ ...form, [key]: e.target.value }),
        style: { margin: '4px 4px 4px 0', padding: '8px 10px', borderRadius: 10, border: '1px solid var(--dsw-alias-border, #d9d9d9)', outline: 'none', background: 'var(--dsw-alias-surface, #fff)', color: 'inherit' },
      })
      return h('div', { style: { padding: 20, maxWidth: 900, color: 'var(--dsw-alias-text-primary, #1a1a1a)', fontFamily: "-apple-system, 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif", letterSpacing: '0.01em', fontSize: 14 } },
        h('h2', null, 'AI 群聊'),
        members.length ? null : h('p', null, '提示：添加第一位成员后开始群聊，key 只存在你自己的浏览器里。'),
        h('h3', null, '成员'),
        members.length
          ? members.map((m, i) => h('div', { key: i },
              `${m.name} · ${m.model} `,
              h('button', { onClick: () => removeMember(i) }, '删除')))
          : h('p', null, '还没有成员，在下面填好 API 添加第一位。'),
        input('name', '名字，如 DeepSeek'),
        input('baseUrl', '接口地址 https://api.deepseek.com/v1'),
        input('model', '模型名 deepseek-chat'),
        input('key', 'API key', 'password'),
        h('button', { onClick: addMember }, '添加成员'),
        h('button', { onClick: checkAll }, '检测 API'),
        h('button', { onClick: () => { if (window.confirm('确定清理全部成员和 API key？此操作不可恢复')) { setMembers([]); saveMembers([]); say('已清理全部 API') } } }, '清理 API'),
        h('h3', null, '讨论'),
        h('textarea', {
          rows: 3, style: { width: '96%' }, placeholder: '输入话题', value: topic,
          onChange: (e) => setTopic(e.target.value),
        }),
        h('label', null, h('input', { type: 'checkbox', checked: debate, onChange: (e) => setDebate(e.target.checked) }), ' 辩论模式 '),
        h('label', null, h('input', { type: 'checkbox', checked: showThinking, onChange: (e) => setShowThinking(e.target.checked) }), ' 显示思考过程 '),
        h('button', { onClick: discuss, disabled: busy }, busy ? '讨论中…' : '开始讨论'),
        lines.map((t, i) => h('pre', { key: i, style: { whiteSpace: 'pre-wrap' } }, t)),
      )
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply(ctx) {
        const register = () => {
          // 左侧面板列表入口 + 主区页面
          ctx.slots.register(
            { name: 'sidebar.panellist', id: 'ai-group-chat', order: 20, label: 'AI 群聊' },
            () => null,
          )
          ctx.slots.register({ name: 'main', key: 'ai-group-chat' }, Page)
          // 右侧栏标签页入口（部分版本侧边栏走这条）
          if (ctx.sidebarRightTabs?.register) {
            ctx.sidebarRightTabs.register({
              id: 'ai-group-chat',
              kind: 'ai-group-chat',
              title: () => null,
              keepMounted: true,
            })
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'ai-group-chat' }, Page)
          }
        }
        try {
          if (ctx.slots.inject) {
            ctx.slots.inject('sidebar.panellist', register)
          } else {
            register()
          }
        } catch (err) {
          console.warn('[ai-group-chat] 侧边栏页面注册失败，请升级 DSH 或改用 panel.html', err)
          try { register() } catch {}
        }
      },
    }
  },
})
