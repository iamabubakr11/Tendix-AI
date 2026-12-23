import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Activity, AlertCircle, ArrowLeft, ArrowRight, BarChart3, Bot, Building2, Check,
  CheckCircle2, ChevronDown, Clock3, Download, FileCheck2, FileSpreadsheet, FileText,
  FolderOpen, LayoutDashboard, Loader2, LogOut, Plus, Search, Settings2, ShieldCheck,
  Sparkles, Trash2, Upload, Users, Wallet, X, ClipboardList, RefreshCw, CircleHelp,
} from 'lucide-react'

const API = '/api'
const TOKEN_KEY = 'tendix_ai_token'

type Status = 'new' | 'analyzing' | 'needs_procurement' | 'quotation' | 'preparing' | 'submitted' | 'won' | 'lost'
type User = { id: number; username: string; full_name: string; created_at?: string }
type DocumentInfo = { id: number; original_name: string; content_type: string; size_bytes: number; created_at: string }
type Requirement = { item: string; quantity?: string | null; unit?: string | null; specifications?: string[]; evidence_needed?: string[]; source_excerpt?: string }
type Analysis = { summary?: string; buyer?: string | null; deadline?: string | null; participation_conditions?: string[]; documents_checklist?: string[]; requirements?: Requirement[]; risks?: string[]; questions_for_procurement?: string[]; analysis_mode?: string }
type OfferLine = { name: string; quantity: number; unit: string; cost_price: number }
type Offer = { lines: Array<OfferLine & { unit_price: number; line_total: number; cost_total: number }>; markup_percent: number; vat_percent: number; cost_total: number; subtotal: number; vat_amount: number; grand_total: number; gross_profit_estimate: number; currency: string; buyer?: string; tender_reference?: string; notes?: string }
type Tender = { id: number; reference: string; title: string; buyer: string; source: string; source_url: string; deadline: string; status: Status; notes: string; analysis_json: Analysis | null; procurement_brief: string; offer_json: Offer | null; created_at: string; updated_at: string; documents: DocumentInfo[] }
type Stats = { total: number; active: number; submitted: number; won: number; lost: number; needs_attention: number }
type ActiveUsers = { count: number; users: User[] }

const statusLabels: Record<Status, string> = {
  new: 'Новый', analyzing: 'Анализируется', needs_procurement: 'На проверке закупок', quotation: 'Коммерческое предложение',
  preparing: 'Подготовка заявки', submitted: 'Подана', won: 'Выигран', lost: 'Не выигран',
}
const statusClasses: Record<Status, string> = {
  new: 's-new', analyzing: 's-analyzing', needs_procurement: 's-needs_procurement', quotation: 's-quotation',
  preparing: 's-preparing', submitted: 's-submitted', won: 's-won', lost: 's-lost',
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = localStorage.getItem(TOKEN_KEY)
  const headers = new Headers(init.headers || {})
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const response = await fetch(`${API}${path}`, { ...init, headers })
  if (!response.ok) {
    let message = `Ошибка ${response.status}`
    try { const payload = await response.json(); message = payload.detail || message } catch { /* no json body */ }
    if (response.status === 401 && token) window.dispatchEvent(new Event('tendix:unauthorized'))
    throw new Error(message)
  }
  return response.json() as Promise<T>
}

function money(value: number) { return new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value || 0) }
function dateLabel(value: string) { if (!value) return 'Не указан'; const d = new Date(value); return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString('ru-RU') }
function initials(name: string) { return name.trim().split(/\s+/).slice(0, 2).map(x => x[0]?.toUpperCase() || '').join('') || 'U' }
function StatusBadge({ status }: { status: Status }) { return <span className={`status ${statusClasses[status]}`}>{statusLabels[status]}</span> }

export default function App() {
  const [user, setUser] = useState<User | null>(null)
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login')
  const [authReady, setAuthReady] = useState(false)
  const [authError, setAuthError] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [toast, setToast] = useState('')
  const [view, setView] = useState<'dashboard' | 'tenders'>('dashboard')
  const [tenders, setTenders] = useState<Tender[]>([])
  const [stats, setStats] = useState<Stats>({ total: 0, active: 0, submitted: 0, won: 0, lost: 0, needs_attention: 0 })
  const [activeUsers, setActiveUsers] = useState<ActiveUsers>({ count: 0, users: [] })
  const [health, setHealth] = useState<{ ai_mode: string; llm_enabled: boolean; llm_model?: string | null } | null>(null)
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [createBusy, setCreateBusy] = useState(false)
  const [detailRefresh, setDetailRefresh] = useState(0)

  const notify = useCallback((message: string) => { setToast(message); window.setTimeout(() => setToast(''), 3400) }, [])
  const signOut = useCallback(() => { localStorage.removeItem(TOKEN_KEY); setUser(null); setTenders([]); setSelectedId(null); setAuthMode('login') }, [])

  useEffect(() => {
    const onUnauthorized = () => signOut()
    window.addEventListener('tendix:unauthorized', onUnauthorized)
    return () => window.removeEventListener('tendix:unauthorized', onUnauthorized)
  }, [signOut])

  useEffect(() => {
    async function boot() {
      const token = localStorage.getItem(TOKEN_KEY)
      try {
        const setup = await fetch(`${API}/auth/setup-status`).then(r => r.json()) as { has_users: boolean }
        setAuthMode(setup.has_users ? 'login' : 'register')
        if (token) {
          const me = await api<User>('/auth/me')
          setUser(me)
        }
      } catch { /* show sign-in */ }
      finally { setAuthReady(true) }
    }
    boot()
  }, [])

  const refreshData = useCallback(async () => {
    if (!user) return
    setLoading(true)
    try {
      const [list, summary, status, system] = await Promise.all([
        api<Tender[]>('/tenders'), api<Stats>('/dashboard/stats'), api<ActiveUsers>('/users/active'), api<any>('/health'),
      ])
      setTenders(list); setStats(summary); setActiveUsers(status); setHealth(system)
    } catch (e) { notify(e instanceof Error ? e.message : 'Не удалось загрузить данные') }
    finally { setLoading(false) }
  }, [user, notify])

  useEffect(() => { if (user) refreshData() }, [user, refreshData])
  useEffect(() => {
    if (!user) return
    const heartbeat = async () => {
      try {
        await api('/auth/heartbeat', { method: 'POST' })
        const active = await api<ActiveUsers>('/users/active')
        setActiveUsers(active)
      } catch { /* auth interceptor handles an expired session */ }
    }
    heartbeat()
    const id = window.setInterval(heartbeat, 30000)
    return () => window.clearInterval(id)
  }, [user])

  async function handleAuth(values: { username: string; password: string; full_name?: string; registration_code?: string }) {
    setAuthBusy(true); setAuthError('')
    try {
      const path = authMode === 'register' ? '/auth/register' : '/auth/login'
      const result = await api<{ access_token: string; user: User }>(path, { method: 'POST', body: JSON.stringify(values) })
      localStorage.setItem(TOKEN_KEY, result.access_token); setUser(result.user); notify(authMode === 'register' ? 'Учётная запись создана' : 'Вы вошли в Tendix AI')
    } catch (e) { setAuthError(e instanceof Error ? e.message : 'Не удалось войти') }
    finally { setAuthBusy(false) }
  }

  async function createTender(values: Record<string, string>) {
    setCreateBusy(true)
    try {
      const created = await api<Tender>('/tenders', { method: 'POST', body: JSON.stringify(values) })
      setCreateOpen(false); setSelectedId(created.id); await refreshData(); notify('Тендер создан')
    } catch (e) { notify(e instanceof Error ? e.message : 'Ошибка создания тендера') }
    finally { setCreateBusy(false) }
  }

  async function deleteTender(tender: Tender) {
    const confirmed = window.confirm(`Полностью удалить тендер «${tender.title}» и все его загруженные документы? Это действие нельзя отменить.`)
    if (!confirmed) return
    try {
      await api(`/tenders/${tender.id}`, { method: 'DELETE' })
      if (selectedId === tender.id) setSelectedId(null)
      await refreshData(); notify('Тендер и связанные файлы удалены')
    } catch (e) { notify(e instanceof Error ? e.message : 'Не удалось удалить тендер') }
  }

  const filteredTenders = useMemo(() => tenders.filter(t => {
    const q = search.trim().toLowerCase()
    const matchesSearch = !q || [t.title, t.reference, t.buyer].some(x => (x || '').toLowerCase().includes(q))
    return matchesSearch && (!filter || t.status === filter)
  }), [tenders, search, filter])

  const selectedTender = tenders.find(t => t.id === selectedId) || null

  if (!authReady) return <div className="loading-screen"><div className="loading-brand">Tendix <span>AI</span></div><Loader2 className="spin" size={22}/></div>
  if (!user) return <AuthScreen mode={authMode} busy={authBusy} error={authError} onSubmit={handleAuth} onToggle={() => { setAuthError(''); setAuthMode(x => x === 'login' ? 'register' : 'login') }} />

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand">Tendix <span>AI</span></div>
      <div className="nav-caption">Рабочее пространство</div>
      <button className={`nav-item ${view === 'dashboard' && selectedId === null ? 'active' : ''}`} onClick={() => { setView('dashboard'); setSelectedId(null) }}><LayoutDashboard size={17}/><span>Обзор</span></button>
      <button className={`nav-item ${view === 'tenders' || selectedId !== null ? 'active' : ''}`} onClick={() => { setView('tenders'); setSelectedId(null) }}><FolderOpen size={17}/><span>Тендеры</span></button>
      <div className="nav-caption nav-spaced">Система</div>
      <div className="sidebar-system"><span className={`system-dot ${health?.llm_enabled ? 'online' : ''}`}/><div><b>{health?.llm_enabled ? 'AI подключён' : 'Локальный режим'}</b><small>{health?.llm_enabled ? health.llm_model : 'Без API-ключа'}</small></div></div>
      <div className="sidebar-bottom">
        <div className="sidebar-note"><b>Общее пространство</b><p>Тендеры доступны всем сотрудникам, которые вошли в Tendix AI.</p></div>
        <div className="user-chip"><div className="avatar">{initials(user.full_name)}</div><div className="user-meta"><strong>{user.full_name}</strong><small>@{user.username}</small></div><button className="icon-btn" title="Выйти" onClick={async () => { try { await api('/auth/logout', { method: 'POST' }) } catch { /* local sign out anyway */ } signOut() }}><LogOut size={15}/></button></div>
      </div>
    </aside>
    <main className="main">
      <header className="topbar"><div className="crumb">Tendix AI <span>/</span> <strong>{selectedTender ? 'Карточка тендера' : view === 'dashboard' ? 'Обзор' : 'Тендеры'}</strong></div><div className="top-actions"><div className="mode-pill"><span className="mini-dot"/>{health?.llm_enabled ? 'ИИ-анализ' : 'Локальное извлечение'}</div><div className="live-users" title={activeUsers.users.map(x => x.full_name).join(', ')}><span className="live-dot"/><Users size={14}/><strong>{activeUsers.count}</strong><span>в сети</span></div><button className="icon-btn refresh-icon" title="Обновить" onClick={refreshData}><RefreshCw size={16}/></button></div></header>
      <div className="page">
        {selectedTender ? <TenderDetail key={`${selectedTender.id}-${detailRefresh}`} tender={selectedTender} onBack={() => setSelectedId(null)} onRefresh={async () => { await refreshData(); setDetailRefresh(x => x + 1) }} onToast={notify} onDelete={() => deleteTender(selectedTender)} /> : view === 'dashboard' ? <Dashboard stats={stats} tenders={tenders} activeUsers={activeUsers.count} onOpen={(id) => { setSelectedId(id); setView('tenders') }} onCreate={() => setCreateOpen(true)} /> : <TenderList tenders={filteredTenders} loading={loading} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} onOpen={id => setSelectedId(id)} onCreate={() => setCreateOpen(true)} onDelete={deleteTender} />}
      </div>
    </main>
    {createOpen && <CreateTenderModal busy={createBusy} onClose={() => setCreateOpen(false)} onCreate={createTender}/>}
    {toast && <div className="toast"><CheckCircle2 size={15}/>{toast}</div>}
  </div>
}

function AuthScreen({ mode, busy, error, onSubmit, onToggle }: { mode: 'login' | 'register'; busy: boolean; error: string; onSubmit: (v: { username: string; password: string; full_name?: string; registration_code?: string }) => void; onToggle: () => void }) {
  const [fullName, setFullName] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [invite, setInvite] = useState('')
  const isRegister = mode === 'register'
  return <div className="auth-screen">
    <section className="auth-hero"><div className="auth-brand">Tendix <span>AI</span></div><div><div className="auth-overline">SMART TENDER WORKSPACE</div><h1>Тендерная работа.<br/><span>Без лишней</span><br/>рутины.</h1><p>Единое рабочее пространство для анализа требований заказчика, подготовки закупочных заданий и коммерческих предложений.</p></div><div className="auth-footer">Tendix AI · Рабочий прототип для тендерных процессов</div></section>
    <section className="auth-panel"><form className="auth-card" onSubmit={e => { e.preventDefault(); onSubmit({ username, password, ...(isRegister ? { full_name: fullName, registration_code: invite } : {}) }) }}>
      <div className="auth-kicker">{isRegister ? 'ПЕРВЫЙ ШАГ' : 'РАБОЧЕЕ ПРОСТРАНСТВО'}</div><h2>{isRegister ? 'Создать аккаунт' : 'С возвращением'}</h2><p>{isRegister ? 'Зарегистрируйте сотрудника, чтобы начать работать с тендерами.' : 'Войдите, чтобы продолжить работу с тендерами компании.'}</p>
      {error && <div className="auth-error"><AlertCircle size={14}/>{error}</div>}
      {isRegister && <div className="auth-field"><label>Имя и фамилия</label><input className="input" value={fullName} onChange={e => setFullName(e.target.value)} placeholder="Например, Абубакр Намозов" required minLength={2}/></div>}
      <div className="auth-field"><label>Имя пользователя</label><input className="input" value={username} onChange={e => setUsername(e.target.value)} placeholder="username" autoComplete="username" required minLength={3}/></div>
      <div className="auth-field"><label>Пароль</label><input className="input" type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="Минимум 8 символов" autoComplete={isRegister ? 'new-password' : 'current-password'} required minLength={isRegister ? 8 : 1}/></div>
      {isRegister && <div className="auth-field"><label>Код приглашения <span className="optional-label">(если выдан)</span></label><input className="input" value={invite} onChange={e => setInvite(e.target.value)} placeholder="Необязательно"/></div>}
      <button className="btn btn-primary auth-submit" disabled={busy}>{busy ? <Loader2 size={15} className="spin"/> : isRegister ? <Plus size={15}/> : <ShieldCheck size={15}/>} {busy ? 'Подождите...' : isRegister ? 'Создать аккаунт' : 'Войти в Tendix AI'}</button>
      <div className="auth-toggle">{isRegister ? 'Уже зарегистрированы?' : 'Впервые в Tendix AI?'} <button className="link-button" type="button" onClick={onToggle}>{isRegister ? 'Войти' : 'Создать аккаунт'}</button></div>
      <div className="auth-security"><ShieldCheck size={13}/> Пароль хранится в виде криптографического хеша.</div>
    </form></section>
  </div>
}

function Dashboard({ stats, tenders, activeUsers, onOpen, onCreate }: { stats: Stats; tenders: Tender[]; activeUsers: number; onOpen: (id: number) => void; onCreate: () => void }) {
  const recent = tenders.slice(0, 6)
  return <>
    <div className="page-heading"><div><div className="eyebrow">РАБОЧЕЕ ПРОСТРАНСТВО · IMCON TRADE</div><h1 className="page-title">Обзор тендеров</h1><p className="subheading">Контролируйте текущие заявки, документы и коммерческие предложения в одном месте.</p></div><button className="btn btn-primary" onClick={onCreate}><Plus size={16}/> Новый тендер</button></div>
    <div className="stats-grid">
      <StatCard label="Всего тендеров" value={stats.total} foot="В общей рабочей базе" icon={<FolderOpen size={16}/>}/>
      <StatCard label="В работе" value={stats.active} foot="На текущих этапах подготовки" icon={<Activity size={16}/>}/>
      <StatCard label="Подано" value={stats.submitted} foot="Заявки отправлены заказчику" icon={<FileCheck2 size={16}/>}/>
      <StatCard label="Выиграно" value={stats.won} foot="Успешные результаты" icon={<CheckCircle2 size={16}/>}/>
    </div>
    <div className="dashboard-lower">
      <section className="card"><div className="card-head"><div><h3>Последние тендеры</h3><p>Недавно созданные и обновлённые записи</p></div><button className="text-link" onClick={() => tenders.length && onOpen(tenders[0].id)}>Открыть последний <ArrowRight size={13}/></button></div>
        {recent.length ? <div className="table-wrap"><table className="data-table"><thead><tr><th>Тендер / Заказчик</th><th>Срок подачи</th><th>Статус</th><th/></tr></thead><tbody>{recent.map(t => <tr key={t.id}><td><button className="table-primary" onClick={() => onOpen(t.id)}>{t.title}</button><div className="table-secondary">{t.reference || 'Без номера'}{t.buyer ? ` · ${t.buyer}` : ''}</div></td><td>{dateLabel(t.deadline)}</td><td><StatusBadge status={t.status}/></td><td><button className="icon-btn dark-icon" onClick={() => onOpen(t.id)}><ArrowRight size={15}/></button></td></tr>)}</tbody></table></div> : <EmptyState onCreate={onCreate}/>}
      </section>
      <section className="card team-card"><div className="card-head"><div><h3>Команда онлайн</h3><p>Сотрудники, активные за последние 2 минуты</p></div><span className="online-number">{activeUsers}</span></div><div className="team-body"><div className="team-visual"><div className="team-circle"><Users size={25}/></div><strong>{activeUsers} {activeUsers === 1 ? 'сотрудник' : activeUsers >= 2 && activeUsers <= 4 ? 'сотрудника' : 'сотрудников'}</strong><span>сейчас в Tendix AI</span></div><div className="team-foot"><span className="live-dot"/> Счётчик обновляется автоматически</div></div></section>
    </div>
  </>
}

function StatCard({ label, value, foot, icon }: { label: string; value: number; foot: string; icon: ReactNode }) { return <div className="card stat-card"><div className="stat-top"><span>{label}</span><span className="stat-icon">{icon}</span></div><div className="stat-value">{value}</div><div className="stat-foot">{foot}</div></div> }

function EmptyState({ onCreate }: { onCreate: () => void }) { return <div className="empty-state"><div className="empty-icon"><FolderOpen size={25}/></div><h3>Пока нет тендеров</h3><p>Создайте первую карточку, чтобы загрузить документацию и начать анализ.</p><button className="btn btn-primary btn-small" onClick={onCreate}><Plus size={14}/> Добавить тендер</button></div> }

function TenderList({ tenders, loading, search, setSearch, filter, setFilter, onOpen, onCreate, onDelete }: { tenders: Tender[]; loading: boolean; search: string; setSearch: (s: string) => void; filter: string; setFilter: (s: string) => void; onOpen: (id: number) => void; onCreate: () => void; onDelete: (t: Tender) => void }) {
  return <>
    <div className="page-heading"><div><div className="eyebrow">РЕЕСТР ЗАКУПОК</div><h1 className="page-title">Тендеры</h1><p className="subheading">Общая база тендеров и этапов участия команды.</p></div><button className="btn btn-primary" onClick={onCreate}><Plus size={16}/> Новый тендер</button></div>
    <div className="filterbar"><div className="search-box"><Search size={15}/><input className="input" value={search} onChange={e => setSearch(e.target.value)} placeholder="Поиск по названию, номеру или заказчику"/></div><select className="select" value={filter} onChange={e => setFilter(e.target.value)}><option value="">Все статусы</option>{Object.entries(statusLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></div>
    <div className="card table-card"><div className="card-head"><div><h3>Список тендеров</h3><p>{tenders.length} записей в общей базе</p></div><span className="count-pill">{tenders.length} всего</span></div>
      {loading ? <div className="loading-row"><Loader2 className="spin"/>Загружаем тендеры...</div> : tenders.length ? <div className="table-wrap"><table className="data-table"><thead><tr><th>Наименование / ID</th><th>Заказчик</th><th>Источник</th><th>Срок подачи</th><th>Статус</th><th/></tr></thead><tbody>{tenders.map(t => <tr key={t.id}><td><button className="table-primary" onClick={() => onOpen(t.id)}>{t.title}</button><div className="table-secondary">{t.reference || 'Без номера'}</div></td><td>{t.buyer || '—'}</td><td>{t.source || '—'}</td><td>{dateLabel(t.deadline)}</td><td><StatusBadge status={t.status}/></td><td><div className="row-actions"><button className="icon-btn dark-icon" title="Открыть" onClick={() => onOpen(t.id)}><ArrowRight size={15}/></button><button className="icon-btn delete-icon" title="Удалить тендер" onClick={() => onDelete(t)}><Trash2 size={15}/></button></div></td></tr>)}</tbody></table></div> : <EmptyState onCreate={onCreate}/>}
    </div>
  </>
}

function CreateTenderModal({ busy, onClose, onCreate }: { busy: boolean; onClose: () => void; onCreate: (values: Record<string, string>) => void }) {
  const [form, setForm] = useState({ reference: '', title: '', buyer: '', source: 'Tenders.tj', source_url: '', deadline: '', notes: '' })
  const change = (key: keyof typeof form, value: string) => setForm(old => ({ ...old, [key]: value }))
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}><div className="modal"><div className="modal-head"><div><div className="eyebrow">НОВАЯ ЗАПИСЬ</div><h2>Создать тендер</h2><p>Добавьте базовую информацию. Документы можно загрузить после создания.</p></div><button className="icon-btn dark-icon" onClick={onClose}><X size={17}/></button></div><form onSubmit={e => { e.preventDefault(); onCreate(form) }}><div className="form-grid"><Field label="Наименование тендера *" full><input className="input" required minLength={2} value={form.title} onChange={e => change('title', e.target.value)} placeholder="Например, поставка офисной мебели"/></Field><Field label="Номер / ID"><input className="input" value={form.reference} onChange={e => change('reference', e.target.value)} placeholder="ID тендера"/></Field><Field label="Заказчик"><input className="input" value={form.buyer} onChange={e => change('buyer', e.target.value)} placeholder="Организация"/></Field><Field label="Источник"><input className="input" value={form.source} onChange={e => change('source', e.target.value)}/></Field><Field label="Срок подачи"><input className="input" type="date" value={form.deadline} onChange={e => change('deadline', e.target.value)}/></Field><Field label="Ссылка на тендер" full><input className="input" value={form.source_url} onChange={e => change('source_url', e.target.value)} placeholder="https://tenders.tj/..."/></Field><Field label="Заметки" full><textarea className="textarea small-textarea" value={form.notes} onChange={e => change('notes', e.target.value)} placeholder="Дополнительная информация"/></Field></div><div className="form-actions"><button type="button" className="btn btn-outline" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy}>{busy ? <Loader2 size={14} className="spin"/> : <Plus size={14}/>} Создать тендер</button></div></form></div></div>
}

function Field({ label, full, children }: { label: string; full?: boolean; children: ReactNode }) { return <div className={`form-field ${full ? 'full' : ''}`}><label>{label}</label>{children}</div> }

function TenderDetail({ tender, onBack, onRefresh, onToast, onDelete }: { tender: Tender; onBack: () => void; onRefresh: () => Promise<void>; onToast: (s: string) => void; onDelete: () => void }) {
  const [uploading, setUploading] = useState(false)
  const [analyzing, setAnalyzing] = useState(false)
  const [analysis, setAnalysis] = useState<Analysis | null>(tender.analysis_json)
  const [procurement, setProcurement] = useState(tender.procurement_brief)
  const [comments, setComments] = useState('')
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState('')
  const [status, setStatus] = useState<Status>(tender.status)
  const [offerLines, setOfferLines] = useState<OfferLine[]>(tender.offer_json?.lines.map(l => ({ name: l.name, quantity: l.quantity, unit: l.unit, cost_price: l.cost_price })) || [])
  const [markup, setMarkup] = useState(tender.offer_json?.markup_percent ?? 0)
  const [vat, setVat] = useState(tender.offer_json?.vat_percent ?? 0)
  const [offer, setOffer] = useState<Offer | null>(tender.offer_json)
  const [buyer, setBuyer] = useState(tender.offer_json?.buyer || tender.buyer || '')
  const [offerNotes, setOfferNotes] = useState(tender.offer_json?.notes || '')
  const [savingOffer, setSavingOffer] = useState(false)

  useEffect(() => { setAnalysis(tender.analysis_json); setProcurement(tender.procurement_brief); setOffer(tender.offer_json); setStatus(tender.status); setBuyer(tender.offer_json?.buyer || tender.buyer || '') }, [tender.id, tender.analysis_json, tender.procurement_brief, tender.offer_json, tender.status, tender.buyer])

  async function uploadFiles(files: FileList | null) {
    if (!files?.length) return
    setUploading(true); setLocalError('')
    try {
      for (const file of Array.from(files)) {
        const data = new FormData(); data.append('file', file)
        const result = await api<{ filename: string; characters_extracted: number; warning?: string }>(`/tenders/${tender.id}/documents`, { method: 'POST', body: data })
        onToast(`${result.filename}: извлечено ${result.characters_extracted.toLocaleString('ru-RU')} символов`)
        if (result.warning) setLocalError(result.warning)
      }
      await onRefresh()
    } catch (e) { setLocalError(e instanceof Error ? e.message : 'Ошибка загрузки') }
    finally { setUploading(false) }
  }
  async function removeDocument(doc: DocumentInfo) {
    if (!window.confirm(`Удалить файл «${doc.original_name}» из тендера?`)) return
    try { await api(`/tenders/${tender.id}/documents/${doc.id}`, { method: 'DELETE' }); setAnalysis(null); await onRefresh(); onToast('Документ удалён') }
    catch (e) { onToast(e instanceof Error ? e.message : 'Ошибка удаления') }
  }
  async function runAnalysis() {
    setAnalyzing(true); setLocalError('')
    try { const result = await api<Analysis>(`/tenders/${tender.id}/analyze`, { method: 'POST' }); setAnalysis(result); await onRefresh(); onToast(result.analysis_mode === 'local_extraction' ? 'Извлечение завершено. Проверьте оригиналы.' : 'ИИ-анализ завершён') }
    catch (e) { setLocalError(e instanceof Error ? e.message : 'Ошибка анализа') }
    finally { setAnalyzing(false) }
  }
  async function updateStatus(next: Status) {
    setStatus(next)
    try { await api(`/tenders/${tender.id}`, { method: 'PATCH', body: JSON.stringify({ status: next }) }); await onRefresh(); onToast('Статус обновлён') }
    catch (e) { setLocalError(e instanceof Error ? e.message : 'Не удалось изменить статус') }
  }
  async function makeProcurementTask() {
    setBusy(true)
    try { const result = await api<{ procurement_brief: string }>(`/tenders/${tender.id}/procurement-task`, { method: 'POST', body: JSON.stringify({ comments }) }); setProcurement(result.procurement_brief); await onRefresh(); onToast('Задание отделу закупок сформировано') }
    catch (e) { setLocalError(e instanceof Error ? e.message : 'Не удалось сформировать задание') }
    finally { setBusy(false) }
  }
  function addOfferLine() { setOfferLines(old => [...old, { name: '', quantity: 1, unit: 'шт.', cost_price: 0 }]) }
  function updateLine(index: number, key: keyof OfferLine, value: string) {
    setOfferLines(old => old.map((line, i) => i === index ? { ...line, [key]: key === 'quantity' || key === 'cost_price' ? Number(value) : value } : line))
  }
  async function saveOffer() {
    setSavingOffer(true)
    try {
      const result = await api<Offer>(`/tenders/${tender.id}/offer`, { method: 'POST', body: JSON.stringify({ lines: offerLines, markup_percent: markup, vat_percent: vat, buyer, notes: offerNotes }) })
      setOffer(result); await onRefresh(); onToast('Коммерческое предложение сохранено')
    } catch (e) { setLocalError(e instanceof Error ? e.message : 'Проверьте строки КП') }
    finally { setSavingOffer(false) }
  }
  async function exportOffer() {
    try {
      const token = localStorage.getItem(TOKEN_KEY)
      const response = await fetch(`${API}/tenders/${tender.id}/offer.xlsx`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.detail || 'Не удалось экспортировать Excel') }
      const blob = await response.blob(); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `tendix_offer_${tender.reference || tender.id}.xlsx`; a.click(); URL.revokeObjectURL(url); onToast('Excel-файл сформирован')
    } catch (e) { onToast(e instanceof Error ? e.message : 'Ошибка экспорта') }
  }
  const analysisRequirements = analysis?.requirements || []
  const totalDocsSize = tender.documents.reduce((sum, d) => sum + d.size_bytes, 0)

  return <>
    <div className="detail-top"><div><button className="back-link" onClick={onBack}><ArrowLeft size={14}/> К списку тендеров</button><div className="eyebrow detail-eyebrow">ТЕНДЕР · {tender.reference || `#${tender.id}`}</div><h1 className="detail-title">{tender.title}</h1><div className="detail-meta"><span><Building2 size={12}/>{tender.buyer || 'Заказчик не указан'}</span><span><Clock3 size={12}/>Срок подачи: {dateLabel(tender.deadline)}</span><span><FileText size={12}/>{tender.documents.length} файлов</span></div></div><div className="detail-actions"><select className="select status-select" value={status} onChange={e => updateStatus(e.target.value as Status)}>{Object.entries(statusLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select><button className="btn btn-outline btn-danger-outline" onClick={onDelete}><Trash2 size={14}/> Удалить</button></div></div>
    {localError && <div className="inline-error"><AlertCircle size={14}/>{localError}<button className="icon-btn" onClick={() => setLocalError('')}><X size={13}/></button></div>}
    <div className="detail-layout">
      <div className="detail-main">
        <section className="card section-card"><div className="section-title"><div><h3>Документы тендера</h3><p>Загрузите пакет документов, скачанный с Tenders.tj.</p></div><span className="count-pill">{tender.documents.length} файла</span></div>
          <label className="file-drop"><input type="file" multiple accept=".pdf,.docx,.xlsx,.txt" hidden onChange={e => uploadFiles(e.target.files)}/><div className="upload-circle"><Upload size={19}/></div><strong>{uploading ? 'Загрузка и извлечение…' : 'Нажмите, чтобы загрузить документы'}</strong><span>PDF · DOCX · XLSX · TXT · до 20 МБ на файл</span></label>
          {tender.documents.length > 0 && <div className="document-list">{tender.documents.map(doc => <div className="file-row" key={doc.id}><div className="file-kind"><FileText size={16}/></div><div className="file-name">{doc.original_name}<small>{formatBytes(doc.size_bytes)} · {new Date(doc.created_at).toLocaleString('ru-RU')}</small></div><button className="icon-btn delete-icon" onClick={() => removeDocument(doc)} title="Удалить файл"><Trash2 size={14}/></button></div>)}<div className="file-total">Общий размер: {formatBytes(totalDocsSize)}</div></div>}
          <div className="analysis-actions"><button className="btn btn-dark" disabled={analyzing || tender.documents.length === 0} onClick={runAnalysis}>{analyzing ? <Loader2 size={15} className="spin"/> : <Sparkles size={15}/>} {analyzing ? 'Анализируем…' : 'Проанализировать документы'}</button><span className="local-label"><span className="local-dot"/>{analysis?.analysis_mode === 'llm_responses' || analysis?.analysis_mode === 'llm_chat_completions' ? 'LLM-анализ' : 'Локальное извлечение'}</span></div>
        </section>
        <section className="card section-card"><div className="section-title"><div><h3>Результат анализа</h3><p>Проверяйте извлечённые сведения по оригиналам.</p></div><span className={`mode-tag ${analysis?.analysis_mode?.startsWith('llm') ? 'mode-ai' : ''}`}>{analysis ? analysis.analysis_mode?.startsWith('llm') ? 'AI' : 'LOCAL' : 'ОЖИДАНИЕ'}</span></div>
          {analysis ? <>
            {analysis.summary && <div className="analysis-summary"><Sparkles size={15}/><p>{analysis.summary}</p></div>}
            <div className="analysis-grid"><div className="analysis-block"><h4>Обязательные условия участия ({analysis.participation_conditions?.length || 0})</h4>{analysis.participation_conditions?.length ? <ul>{analysis.participation_conditions.map((x, i) => <li key={i}>{x}</li>)}</ul> : <p>Условия не извлечены. Сверьте исходную форму.</p>}</div><div className="analysis-block"><h4>Документы и подтверждения ({analysis.documents_checklist?.length || 0})</h4>{analysis.documents_checklist?.length ? <ul>{analysis.documents_checklist.map((x, i) => <li key={i}>{x}</li>)}</ul> : <p>Проверьте перечень обязательных документов в пакете.</p>}</div></div>
            <div className="requirement-head"><h4>Требования к товарам</h4><span>{analysisRequirements.length} позиций</span></div>
            {analysisRequirements.length ? analysisRequirements.map((req, i) => <div className="req-item" key={i}><div className="req-top"><div><div className="req-name">{req.item}</div><div className="req-meta">Количество: <b>{req.quantity || 'не извлечено'}</b> {req.unit || ''}</div></div><span className="req-index">{String(i + 1).padStart(2, '0')}</span></div>{req.specifications?.length ? <ul className="req-specs">{req.specifications.map((s, j) => <li key={j}>{s}</li>)}</ul> : <div className="muted-small">Подробные характеристики не найдены — откройте оригинал.</div>}{req.evidence_needed?.length ? <div className="req-evidence"><b>Подтвердить:</b> {req.evidence_needed.join('; ')}</div> : null}</div>) : <div className="notice">Позиции не извлечены. Проверьте загруженные документы.</div>}
            {analysis.risks?.length ? <div className="analysis-block risk-block"><h4><AlertCircle size={13}/> Важные замечания ({analysis.risks.length})</h4><ul>{analysis.risks.map((x, i) => <li key={i}>{x}</li>)}</ul></div> : null}
            {analysis.questions_for_procurement?.length ? <div className="analysis-block"><h4>Вопросы отделу закупок</h4><ul>{analysis.questions_for_procurement.map((x, i) => <li key={i}>{x}</li>)}</ul></div> : null}
            <div className="human-check"><ShieldCheck size={14}/> Локальное извлечение не является смысловым ИИ-анализом. Все сведения и соответствие товаров должен подтвердить сотрудник.</div>
          </> : <div className="empty-inline"><Bot size={22}/><b>Анализ ещё не запускался</b><span>Загрузите документы и нажмите «Проанализировать документы».</span></div>}
        </section>
      </div>
      <aside className="detail-side">
        <section className="card section-card"><div className="section-title"><div><h3>Этап тендера</h3><p>Текущий статус заявки</p></div><Activity size={16} className="soft-icon"/></div><StatusBadge status={status}/><div className="stage-list">{(['new','needs_procurement','quotation','preparing','submitted'] as Status[]).map((s, i) => <div className={`stage-row ${status === s ? 'current' : ''}`} key={s}><span className="stage-number">{i + 1}</span><span>{statusLabels[s]}</span>{status === s && <Check size={14}/>}</div>)}</div><div className="result-pills"><button className={`result-btn won ${status === 'won' ? 'selected' : ''}`} onClick={() => updateStatus('won')}><CheckCircle2 size={13}/> Выигран</button><button className={`result-btn lost ${status === 'lost' ? 'selected' : ''}`} onClick={() => updateStatus('lost')}><X size={13}/> Не выигран</button></div></section>
        <section className="card section-card"><div className="section-title"><div><h3>Задание отделу закупок</h3><p>Сформируйте рабочий бриф по извлечённым требованиям.</p></div><ClipboardList size={16} className="soft-icon"/></div><textarea className="textarea compact-textarea" value={comments} onChange={e => setComments(e.target.value)} placeholder="Дополнительные комментарии для отдела закупок…"/><button className="btn btn-outline full-btn" disabled={!analysis || busy} onClick={makeProcurementTask}>{busy ? <Loader2 size={14} className="spin"/> : <ClipboardList size={14}/>} Сформировать задание</button>{procurement && <><textarea className="textarea brief-output" readOnly value={procurement}/><button className="btn btn-dark full-btn" onClick={() => { navigator.clipboard.writeText(procurement); onToast('Задание скопировано') }}>Скопировать задание</button></>}</section>
      </aside>
    </div>
    <section className="card section-card offer-card"><div className="section-title"><div><h3>Коммерческое предложение</h3><p>Введите подтверждённые закупочные цены. Все суммы рассчитываются автоматически.</p></div><div className="offer-symbol"><Wallet size={17}/></div></div>
      <div className="offer-meta-grid"><Field label="Заказчик"><input className="input" value={buyer} onChange={e => setBuyer(e.target.value)} placeholder="Наименование заказчика"/></Field><Field label="Наценка, %"><input className="input" type="number" min="0" max="1000" step="0.1" value={markup} onChange={e => setMarkup(Number(e.target.value))}/></Field><Field label="НДС, %"><input className="input" type="number" min="0" max="100" step="0.1" value={vat} onChange={e => setVat(Number(e.target.value))}/></Field><Field label="Валюта"><input className="input" value="TJS — сомони" disabled/></Field></div>
      <div className="offer-table-head"><span>Наименование товара / услуги</span><span>Кол-во</span><span>Ед.</span><span>Закуп. цена</span><span/></div>
      {offerLines.map((line, i) => <div className="offer-line" key={i}><input className="input" value={line.name} onChange={e => updateLine(i, 'name', e.target.value)} placeholder="Наименование"/><input className="input" type="number" min="0.01" step="0.01" value={line.quantity} onChange={e => updateLine(i, 'quantity', e.target.value)}/><input className="input" value={line.unit} onChange={e => updateLine(i, 'unit', e.target.value)} placeholder="шт."/><input className="input" type="number" min="0" step="0.01" value={line.cost_price} onChange={e => updateLine(i, 'cost_price', e.target.value)}/><button className="icon-btn delete-icon" title="Удалить строку" onClick={() => setOfferLines(old => old.filter((_, idx) => idx !== i))}><X size={14}/></button></div>)}
      <button className="add-line" onClick={addOfferLine}><Plus size={14}/> Добавить позицию</button>
      <Field label="Примечание к предложению"><textarea className="textarea small-textarea" value={offerNotes} onChange={e => setOfferNotes(e.target.value)} placeholder="Условия оплаты, поставки, гарантия…"/></Field>
      <div className="offer-bottom"><div className="offer-hint"><AlertCircle size={13}/> Ставку НДС, наценку и цены подтвердите по условиям конкретного тендера.</div><div className="offer-buttons"><button className="btn btn-primary" disabled={savingOffer || offerLines.length === 0 || offerLines.some(x => !x.name.trim() || x.quantity <= 0 || x.cost_price < 0)} onClick={saveOffer}>{savingOffer ? <Loader2 size={14} className="spin"/> : <Check size={14}/>} Сохранить КП</button><button className="btn btn-dark" disabled={!offer} onClick={exportOffer}><Download size={14}/> Скачать Excel</button></div></div>
      {offer && <div className="saved-summary"><div><span>Себестоимость</span><b>{money(offer.cost_total)} TJS</b></div><div><span>Прибыль до прочих расходов</span><b>{money(offer.gross_profit_estimate)} TJS</b></div><div className="grand-total"><span>Итого с НДС</span><b>{money(offer.grand_total)} TJS</b></div></div>}
    </section>
  </>
}

function formatBytes(bytes: number) { if (bytes < 1024) return `${bytes} Б`; if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`; return `${(bytes / (1024 * 1024)).toFixed(2)} МБ` }
