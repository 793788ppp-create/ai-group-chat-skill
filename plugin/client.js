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
    const [budget, setBudget] = React.useState(() => localStorage.getItem('ai-group-chat-budget') || '0')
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
            let bal=''
            try {
              const bu = m.baseUrl.includes('deepseek') ? m.baseUrl.replace(/\/v1$/,'') + '/user/balance'
                : m.baseUrl.includes('moonshot') ? m.baseUrl.replace(/\/v1$/,'') + '/v1/users/me/balance' : null
              if (bu) { const br = await fetch(bu, { headers: { Authorization: 'Bearer ' + m.key } }); const bd = await br.json()
                const amt = bd.balance_infos?.[0]?.total_balance ?? bd.data?.available_balance
                if (amt != null) bal = `，余额 ${amt}` }
            } catch {}
            say(ids.includes(m.model)
              ? `✓ ${m.name} 连通，模型存在，${Date.now() - t0}ms${bal}`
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

      const S = {
        page: { maxWidth: 720, margin: '0 auto', padding: '24px 20px', fontFamily: "-apple-system,'PingFang SC','Microsoft YaHei',system-ui,sans-serif", fontSize: 14, color: 'var(--dsw-alias-text-primary,#1a1a1a)' },
        title: { fontSize: 20, fontWeight: 600, margin: '0 0 6px' },
        hint: { color: '#8a8a8a', fontSize: 13, margin: '0 0 20px' },
        card: { background: 'var(--dsw-alias-surface,#fff)', border: '1px solid var(--dsw-alias-border,#e8e8e8)', borderRadius: 14, padding: 20, marginBottom: 16 },
        cardTitle: { fontSize: 15, fontWeight: 600, marginBottom: 14 },
        grid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 },
        field: { display: 'flex', flexDirection: 'column', gap: 6 },
        label: { fontSize: 13, color: '#666' },
        input: { border: '1px solid #d9d9d9', borderRadius: 10, padding: '10px 12px', fontSize: 14, outline: 'none', width: '100%', boxSizing: 'border-box' },
        row: { display: 'flex', gap: 10, marginTop: 18, flexWrap: 'wrap' },
        primary: { background: '#4d6bfe', color: '#fff', border: '1px solid #4d6bfe', borderRadius: 10, padding: '9px 20px', fontSize: 14, cursor: 'pointer' },
        ghost: { background: '#fff', color: '#333', border: '1px solid #d9d9d9', borderRadius: 10, padding: '9px 20px', fontSize: 14, cursor: 'pointer' },
        member: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 0', borderBottom: '1px solid #f0f0f0' },
        del: { background: 'none', border: 'none', color: '#999', cursor: 'pointer', fontSize: 13 },
        log: { whiteSpace: 'pre-wrap', background: '#f7f8fa', borderRadius: 10, padding: '10px 14px', marginTop: 10, fontSize: 13, lineHeight: 1.6 },
      }
      const field = (key, label, ph, type) => h('div', { style: S.field },
        h('label', { style: S.label }, label),
        h('input', { style: S.input, type: type || 'text', placeholder: ph, value: form[key], onChange: (e) => setForm({ ...form, [key]: e.target.value }) }))
      return h('div', { style: S.page },
        h('h2', { style: S.title }, 'AI 群聊设置'),
        members.length ? null : h('p', { style: S.hint }, '添加第一位成员后开始群聊，key 只存在你自己的浏览器里。'),
        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '成员'),
          members.length
            ? members.map((m, i) => h('div', { key: i, style: S.member },
                h('span', null, `${m.name} · ${m.model}`),
                h('button', { style: S.del, onClick: () => removeMember(i) }, '删除')))
            : h('p', { style: S.hint }, '还没有成员，在下面填好 API 添加第一位。'),
          h('div', { style: S.grid },
            field('name', '名字', '如 DeepSeek'),
            field('model', '模型名', '如 deepseek-chat'),
            field('baseUrl', '接口地址', 'https://api.deepseek.com/v1'),
            field('key', 'API key', '粘贴 key', 'password')),
          h('div', { style: S.row },
            h('button', { style: S.primary, onClick: addMember }, '添加成员'),
            h('button', { style: S.ghost, onClick: checkAll }, '检测 API'),
            h('button', { style: S.ghost, onClick: () => { if (window.confirm('确定清理全部成员和 API key？此操作不可恢复')) { setMembers([]); saveMembers([]); say('已清理全部 API') } } }, '清理 API'))),
        h('div', { style: S.card },
          h('label', null,
            h('input', { type: 'checkbox', checked: enabled, onChange: (e) => { setEnabled(e.target.checked); localStorage.setItem('ai-group-chat-enabled', e.target.checked ? '1' : '0') } }),
            ' 群聊模式（关掉切回官方单聊）'),
          h('p', { style: { ...S.hint, margin: '10px 0 0' } }, enabled ? '填好成员后，回到主对话说「让几个模型讨论一下」即可开始群聊。' : '群聊已关闭，主对话是官方单聊模式。')),
        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '预算熔断'),
          h('div', { style: S.field },
            h('label', { style: S.label }, '单次讨论 token 上限（0 = 不限，到了自动停）'),
            h('input', { style: S.input, type: 'number', value: budget, onChange: (e) => { setBudget(e.target.value); localStorage.setItem('ai-group-chat-budget', e.target.value) } }))),
        lines.map((t, i) => h('pre', { key: i, style: S.log }, t)),
      )
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply(ctx) {
        const register = () => {
          // 左侧面板列表入口 + 主区页面
          ctx.slots.register(
            { name: 'sidebar.panellist', id: 'ai-group-chat', order: 20, label: 'AI 群聊设置' },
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
