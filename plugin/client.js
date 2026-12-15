// dsh-ai-group-chat 浏览器侧：侧边栏入口 + 群聊设置页面
// 由 Happy 与 AI 助手奶蛙共同整理。MIT License。
// 页面 key 明文存本机浏览器 localStorage，仅用于浏览器直连测试，不参与服务端工具调用（服务端只读环境变量）。
// 讨论在主对话进行，本页只做成员配置/检测/预算/开关。
// 本页无法直接读写服务端成员状态：每位成员的启用开关仅为本页本地标记（影响本页检测），
// 服务端启停请在主对话用 ai_group_chat_members 工具的 enable/disable。
// 报错处理：单成员失败只标记该成员，不拖垮整页；注册失败降级为控制台警告。
window.__ModuleLoader__.load({
  id: 'dsh-ai-group-chat',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const LS_KEY = 'ai-group-chat-members'
    const PALETTE = ['#4d6bfe', '#16a34a', '#d97706', '#7c3aed', '#db2777', '#0891b2']
    const colorOf = (n) => PALETTE[[...String(n)].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length]
    const SHORTCUTS = [
      ['DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-flash'],
      ['千问', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus'],
      ['Kimi', 'https://api.moonshot.cn/v1', 'kimi-k2-turbo-preview'],
    ]
    const ENV_NAMES = { '千问': 'DASHSCOPE_API_KEY', '豆包': 'ARK_API_KEY', 'DeepSeek': 'DEEPSEEK_API_KEY', 'Kimi': 'MOONSHOT_API_KEY' }
    const envNameOf = (m, i) => ENV_NAMES[m.name] || (/^[A-Za-z][A-Za-z0-9]*$/.test(m.name) ? m.name.toUpperCase() + '_API_KEY' : 'MEMBER_' + (i + 1) + '_API_KEY')
    const EXAMPLES = ['让几个模型讨论要不要读研', '让它们辩论：本地跑模型还是用云端 API']

    function loadMembers() {
      try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]') } catch (err) {
        console.error('[ai-group-chat] 本页成员草稿读取失败，按空名单处理。错误原文：', err)
        return []
      }
    }
    function saveMembers(v) {
      try { localStorage.setItem(LS_KEY, JSON.stringify(v)) } catch (err) {
        console.error('[ai-group-chat] 本页成员草稿保存失败（浏览器存储可能已满或被禁用）。错误原文：', err)
      }
    }

    function Page() {
      const [members, setMembers] = React.useState(loadMembers)
      const [budget, setBudget] = React.useState(() => localStorage.getItem('ai-group-chat-budget') || '0')
      const [enabled, setEnabled] = React.useState(() => localStorage.getItem('ai-group-chat-enabled') !== '0')
      const [form, setForm] = React.useState({ name: '', baseUrl: '', model: '', key: '' })
      const [showKey, setShowKey] = React.useState(false)
      const [logs, setLogs] = React.useState([]) // {text, kind: 'ok'|'bad'|'info', name?, retry?}
      const [checking, setChecking] = React.useState({})
      const [wide, setWide] = React.useState(() => typeof window === 'undefined' || window.innerWidth >= 640)
      const [dark, setDark] = React.useState(() => typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
      const nameRef = React.useRef(null)
      const endRef = React.useRef(null)
      const autoScroll = React.useRef(true)

      React.useEffect(() => {
        const onResize = () => setWide(window.innerWidth >= 640)
        const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
        const onScheme = (e) => setDark(e.matches)
        const onScroll = () => {
          autoScroll.current = window.innerHeight + window.scrollY >= document.body.scrollHeight - 80
        }
        window.addEventListener('resize', onResize)
        window.addEventListener('scroll', onScroll, { passive: true })
        mq?.addEventListener?.('change', onScheme)
        return () => {
          window.removeEventListener('resize', onResize)
          window.removeEventListener('scroll', onScroll)
          mq?.removeEventListener?.('change', onScheme)
        }
      }, [])
      React.useEffect(() => {
        if (autoScroll.current) endRef.current?.scrollIntoView?.({ behavior: 'smooth' })
      }, [logs])

      const say = (text, kind = 'info', name, retry) =>
        setLogs((prev) => [...prev, { text, kind, name, retry }])

      const addMember = () => {
        if (!form.name || !form.baseUrl || !form.model || !form.key) return say('⚠️ 四项都要填：名字、接口地址、模型名、API key', 'bad')
        const next = [...members, { ...form, baseUrl: form.baseUrl.replace(/\/$/, ''), enabled: true }]
        setMembers(next); saveMembers(next)
        setForm({ name: '', baseUrl: '', model: '', key: '' })
        say(`✓ 已添加成员 ${form.name}，建议点「检测 API」验一遍`, 'ok', form.name)
      }
      const removeMember = (i) => {
        const next = members.filter((_, j) => j !== i)
        setMembers(next); saveMembers(next)
      }
      // 启用开关仅本页本地标记（旧数据无 enabled 视为启用），不写服务端；
      // 服务端启停请在主对话用成员工具 enable/disable，同步文本会带上停用标记方便转达。
      const toggleMember = (i) => {
        const next = members.map((m, j) => (j === i ? { ...m, enabled: m.enabled === false } : m))
        setMembers(next); saveMembers(next)
        say(next[i].enabled
          ? `✓ ${next[i].name} 已在本页标记为启用（仅本页；服务端启停请在主对话用成员工具 enable）`
          : `✓ ${next[i].name} 已在本页标记为停用（仅本页，本页检测将跳过；服务端停用请在主对话用成员工具 disable）`)
      }
      const checkOne = async (m) => {
        setChecking((p) => ({ ...p, [m.name]: true }))
        const t0 = Date.now()
        try {
          const r = await fetch(m.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + m.key } })
          if (!r.ok) throw new Error(`HTTP ${r.status}${r.status === 401 || r.status === 403 ? '，key 无效（去控制台核对）' : ''}`)
          const d = await r.json()
          const ids = (d.data || []).map((x) => x.id)
          let bal = ''
          try {
            const bu = m.baseUrl.includes('deepseek') ? m.baseUrl.replace(/\/v1$/, '') + '/user/balance'
              : m.baseUrl.includes('moonshot') ? m.baseUrl.replace(/\/v1$/, '') + '/v1/users/me/balance' : null
            if (bu) {
              const br = await fetch(bu, { headers: { Authorization: 'Bearer ' + m.key } })
              const bd = await br.json()
              const amt = bd.balance_infos?.[0]?.total_balance ?? bd.data?.available_balance
              if (amt != null) bal = `，余额 ${amt}`
            }
          } catch {}
          if (ids.includes(m.model)) say(`✓ ${m.name} 连通，模型存在，${Date.now() - t0}ms${bal}`, 'ok', m.name)
          else say(`✗ ${m.name} 连通但模型 ${m.model} 不在可用列表（共 ${ids.length} 个），改模型名再试`, 'bad', m.name, () => checkOne(m))
        } catch (e) {
          say(`✗ ${m.name} · ${e.message || '网络错误：可能是地址写错，或该厂商不允许浏览器直连（跨域），可改用对话里的检测工具'}`, 'bad', m.name, () => checkOne(m))
        } finally {
          setChecking((p) => ({ ...p, [m.name]: false }))
        }
      }
      const checkAll = async () => {
        if (!members.length) return say('⚠️ 还没有成员，先添加', 'bad')
        const active = members.filter((m) => m.enabled !== false) // 本页标记停用的跳过检测
        if (!active.length) return say('⚠️ 成员在本页全部标记为停用，先勾选启用再检测', 'bad')
        await Promise.all(active.map(checkOne)) // 并行检测，谁先回来谁先报
      }

      // 设计 token：字号 12/13/15/18，间距 4/8/12/16/24，圆角 8/14/18
      const T = dark
        ? { bg: '#0f1115', card: '#171a20', line: '#262a33', text: '#e6e8ee', muted: '#9aa3b2', brand: '#4d6bfe', ok: '#16a34a', bad: '#dc2626' }
        : { bg: '#f7f7f8', card: '#ffffff', line: '#e8e8e8', text: '#1a1a1a', muted: '#6b7280', brand: '#4d6bfe', ok: '#16a34a', bad: '#dc2626' }
      const S = {
        page: { maxWidth: 720, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '24px 16px', fontFamily: "-apple-system,'PingFang SC','Microsoft YaHei',system-ui,sans-serif", fontSize: 15, color: `var(--dsw-alias-text-primary,${T.text})` },
        title: { fontSize: 18, fontWeight: 600, margin: '0 0 4px' },
        hint: { color: T.muted, fontSize: 13, margin: '0 0 16px' },
        card: { background: `var(--dsw-alias-surface,${T.card})`, border: `1px solid var(--dsw-alias-border,${T.line})`, borderRadius: 14, padding: 16, marginBottom: 16, transition: 'background .15s,border-color .15s' },
        cardTitle: { fontSize: 15, fontWeight: 600, marginBottom: 12 },
        grid: wide
          ? { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 12px' }
          : { display: 'flex', flexDirection: 'column' },
        field: { display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 },
        label: { fontSize: 13, color: T.muted },
        input: { border: `1px solid ${T.line}`, borderRadius: 12, padding: '12px 14px', minHeight: 44, fontSize: 16, outline: 'none', width: '100%', boxSizing: 'border-box', background: T.card, color: T.text, fontFamily: 'inherit' },
        row: { display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' },
        primary: { background: T.brand, color: '#fff', border: `1px solid ${T.brand}`, borderRadius: 12, minHeight: 44, padding: '12px 16px', fontSize: 15, cursor: 'pointer', width: '100%', display: 'block', transition: 'background .15s' },
        ghost: { background: T.card, color: T.text, border: `1px solid ${T.line}`, borderRadius: 12, minHeight: 44, padding: '12px 16px', fontSize: 15, cursor: 'pointer', flex: 1, transition: 'border-color .15s,color .15s' },
        chip: { background: T.card, color: T.text, border: `1px solid ${T.line}`, borderRadius: 18, minHeight: 44, padding: '8px 12px', fontSize: 13, cursor: 'pointer' },
        member: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '8px 0', borderBottom: `1px solid ${T.line}` },
        del: { background: 'none', border: 'none', color: T.muted, cursor: 'pointer', fontSize: 13, minHeight: 44, padding: '8px 12px' },
        avatar: (name) => ({ width: 24, height: 24, borderRadius: '50%', background: colorOf(name), color: '#fff', fontSize: 12, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginRight: 8, verticalAlign: -6, flex: 'none' }),
        log: (entry) => ({
          whiteSpace: 'pre-wrap', background: T.card, border: `1px solid ${T.line}`,
          borderLeft: `3px solid ${entry.name ? colorOf(entry.name) : entry.kind === 'bad' ? T.bad : T.brand}`,
          borderRadius: '4px 14px 14px 4px', padding: '12px 16px', marginTop: 12, fontSize: 13, lineHeight: 1.6,
          color: entry.kind === 'bad' ? T.bad : entry.kind === 'ok' ? T.ok : T.text,
          display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        }),
        retry: { background: T.card, color: T.text, border: `1px solid ${T.line}`, borderRadius: 8, minHeight: 44, padding: '8px 12px', fontSize: 13, cursor: 'pointer' },
      }
      const field = (key, label, ph, type, ref) => h('div', { style: S.field },
        h('label', { style: S.label }, label),
        key === 'key'
          ? h('div', { style: { position: 'relative' } },
              h('input', { style: { ...S.input, paddingRight: 52 }, type: showKey ? 'text' : 'password', placeholder: ph, value: form[key], onChange: (e) => setForm({ ...form, [key]: e.target.value }) }),
              h('button', {
                type: 'button', 'aria-label': '显示或隐藏 key',
                style: { position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', minWidth: 44, minHeight: 44, background: 'none', border: 'none', color: T.muted, cursor: 'pointer', fontSize: 13 },
                onClick: () => setShowKey(!showKey),
              }, showKey ? '隐藏' : '显示'))
          : h('input', { ref, style: S.input, type: type || 'text', placeholder: ph, value: form[key], onChange: (e) => setForm({ ...form, [key]: e.target.value }) }))
      const avatar = (name) => h('span', { style: S.avatar(name) }, [...String(name)][0] || '?')

      return h('div', { style: S.page },
        h('h2', { style: S.title }, 'AI 群聊设置'),
        // 显著标注：DSH client 侧没有可调用服务端工具的通道，本页与服务端无同步
        h('div', {
          style: {
            border: `1px solid ${T.bad}`, borderLeft: `4px solid ${T.bad}`, borderRadius: 14,
            padding: '12px 16px', marginBottom: 16, fontSize: 13, lineHeight: 1.6, color: T.text,
            background: T.card,
          },
        },
          h('b', null, '⚠️ 本页只是本地草稿与标记，不影响服务端工具。'),
          '下面的成员名单、启停开关、群聊模式开关、预算都只存在你自己的浏览器里，与服务端成员名单（~/.dsh/ai-group-chat-members.json）没有同步；服务端名单以主对话里查到的为准。停用/启用成员请在主对话里说，由成员工具执行；本页成员想同步到服务端，用「复制同步文本」粘贴到主对话。'),
        members.length ? null : h('p', { style: S.hint }, '添加第一位成员后开始群聊，key 只存在你自己的浏览器里。'),
        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '成员（本页草稿，与服务端名单无同步）'),
          members.length
            ? members.map((m, i) => h('div', { key: i, style: S.member },
                h('span', { style: { minWidth: 0, overflowWrap: 'anywhere', opacity: m.enabled === false ? 0.5 : 1 } },
                  avatar(m.name),
                  h('b', { style: { color: colorOf(m.name) } }, m.name),
                  ` · ${m.model} `,
                  h('small', { style: { color: T.muted } }, m.baseUrl),
                  m.enabled === false ? h('small', { style: { color: T.muted } }, '（本页已停用）') : null,
                  checking[m.name] ? h('small', { style: { color: T.muted } }, ' 检测中…') : null),
                h('span', { style: { display: 'inline-flex', alignItems: 'center', flex: 'none' } },
                  h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, minHeight: 44, fontSize: 13, color: T.muted, cursor: 'pointer' } },
                    h('input', { type: 'checkbox', style: { width: 20, height: 20 }, checked: m.enabled !== false, onChange: () => toggleMember(i) }),
                    '启用（仅本页）'),
                  h('button', { style: S.del, onClick: () => removeMember(i) }, '删除'))))
            : h('div', null,
                h('p', { style: { ...S.hint, margin: '0 0 8px' } }, '还没有成员，先加一个吧。'),
                h('button', { style: S.ghost, onClick: () => nameRef.current?.focus() }, '添加第一位成员')),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '12px 0' } },
            SHORTCUTS.map(([n, u, m]) =>
              h('button', { key: n, style: S.chip, onClick: () => setForm({ ...form, name: n, baseUrl: u, model: m }) }, n))),
          h('div', { style: S.grid },
            field('name', '名字', '如 DeepSeek', 'text', nameRef),
            field('model', '模型名', '如 deepseek-flash'),
            field('baseUrl', '接口地址', 'https://api.deepseek.com/v1'),
            field('key', 'API key（仅浏览器直连测试）', '粘贴 key，明文存本机浏览器', 'password')),
          h('p', { style: { ...S.hint, margin: '0 0 12px' } }, '成员旁的「启用」开关仅为本页本地标记（影响本页检测），不影响服务端工具；服务端启停请在主对话里说「停用/启用某成员」，由成员工具 enable/disable 执行。'),
          h('button', { style: S.primary, onClick: addMember }, '添加成员'),
          h('div', { style: S.row },
            h('button', { style: S.ghost, onClick: checkAll }, '检测 API'),
            h('button', { style: S.ghost, onClick: () => {
              const text = '请把这些成员同步到群聊（key 用环境变量名占位，我稍后设置；标注停用的请同步后用成员工具 disable）：\n' + members.map((m, i) => `- ${m.name} ${m.baseUrl} ${m.model} 环境变量 ${envNameOf(m, i)}${m.enabled === false ? '（停用）' : ''}`).join('\n')
              navigator.clipboard?.writeText(text); say('✓ 同步文本已复制，粘贴到主对话发给 AI 即可', 'ok')
            } }, '复制同步文本'),
            h('button', { style: S.ghost, onClick: () => { if (window.confirm('确定清理全部成员和 API key？此操作不可恢复')) { setMembers([]); saveMembers([]); say('已清理全部 API') } } }, '清理 API'))),
        h('div', { style: S.card },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 44, fontSize: 13 } },
            h('input', { type: 'checkbox', style: { width: 20, height: 20 }, checked: enabled, onChange: (e) => { setEnabled(e.target.checked); localStorage.setItem('ai-group-chat-enabled', e.target.checked ? '1' : '0') } }),
            ' 群聊模式（仅本页标记，不影响服务端工具/主对话）'),
          h('p', { style: { ...S.hint, margin: '8px 0 0' } }, enabled ? '填好成员后，回到主对话说「让几个模型讨论一下」即可开始群聊。示例话题：' : '本页标记为关闭；服务端工具不受此开关影响，要停用成员请在主对话里说。'),
          enabled ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
            EXAMPLES.map((t) => h('button', {
              key: t, style: S.chip,
              onClick: () => { navigator.clipboard?.writeText(t); say(`✓ 示例已复制，粘贴到主对话发送：${t}`) },
            }, t))) : null),
        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '预算熔断（仅本页记录，服务端以 budget_tokens / monthly_budget_tokens 参数或插件配置为准）'),
          h('div', { style: S.field },
            h('label', { style: S.label }, '单次讨论 token 上限（0 = 不限，到了自动停；月度上限在插件配置 monthlyBudgetTokens 里设）'),
            h('input', { style: S.input, type: 'number', value: budget, onChange: (e) => { setBudget(e.target.value); localStorage.setItem('ai-group-chat-budget', e.target.value) } }))),
        logs.map((entry, i) => h('div', { key: i, style: S.log(entry) },
          h('span', null, entry.name ? avatar(entry.name) : null, entry.text),
          entry.retry ? h('button', { style: S.retry, onClick: entry.retry }, '重试') : null)),
        h('div', { ref: endRef }),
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
          console.error('[ai-group-chat] 侧边栏页面注册失败，请升级 DSH 后重试。错误原文：', err)
          try {
            register()
          } catch (err2) {
            console.error('[ai-group-chat] 侧边栏页面重试注册仍失败，设置页入口不可用（服务端工具不受影响）。错误原文：', err2)
          }
        }
      },
    }
  },
})
