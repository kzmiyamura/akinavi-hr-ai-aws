import { useState, useCallback, useMemo } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Building2, ChevronDown, Loader2, X } from 'lucide-react'
import { fetchAllAgentCompanies, updateAgentCompanyStatus, fetchAgentCompanyStats } from '../lib/db/agentCompanies'
import type { AgentCompany, AgentCompanyProfile, AgentCompanyStats, LicenseStatus } from '../lib/db/agentCompanies'
import { sortAgentCompanies, sortMetaLabel, AGENT_SORT_OPTIONS } from '../lib/agentCompanySort'
import type { AgentSortKey } from '../lib/agentCompanySort'

const LICENSE_STATUS_OPTIONS: { value: LicenseStatus; label: string; color: string }[] = [
  { value: 'unknown', label: '未確認', color: 'text-gray-500' },
  { value: 'haken', label: '派遣可', color: 'text-blue-700' },
  { value: 'shokai', label: '紹介可', color: 'text-green-700' },
  { value: 'both', label: '派遣・紹介可', color: 'text-blue-700' },
  // 自動照合が引けなかった状態。「免許なし」と別に持つ（断定できるのは人だけ）
  { value: 'notfound', label: '照合できず', color: 'text-amber-700' },
  { value: 'none', label: '免許なし', color: 'text-red-600' },
]

/**
 * 取引先の傾向を1行に畳んで出す。
 *
 * 出す順は「何人来たか → いくらの人か → どんな人か → 手間がかかるか」。
 * **経歴書添付率が低い会社は毎回こちらから催促が要る**ので、低いときだけ色を変える
 * （実測: j-tech.co.jp は99人中6%しか経歴書が付いてこない・2026-09-20）。
 */
function StatsLine({ s }: { s: AgentCompanyStats }) {
  const cell = (label: string, value: string, cls = 'text-gray-600') => (
    <span className="shrink-0">
      <span className="text-gray-400">{label}</span>
      <span className={`ml-0.5 font-medium ${cls}`}>{value}</span>
    </span>
  )
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] mt-0.5">
      {cell('', `${s.people}人`, 'text-gray-700')}
      {s.people_7d > 0 && cell('直近7日', `${s.people_7d}人`, 'text-emerald-700')}
      {s.rate_median != null && cell('単価', `${Math.round(s.rate_median)}万`)}
      {s.exp_median != null && cell('経験', `${Math.round(s.exp_median)}年`)}
      {s.age_median != null && cell('年齢', `${Math.round(s.age_median)}歳`)}
      {cell('経歴書', `${s.attach_pct}%`, s.attach_pct < 30 ? 'text-red-600' : 'text-gray-600')}
      {cell('自社', `${s.own_pct}%`, s.own_pct < 20 ? 'text-amber-700' : 'text-gray-600')}
    </div>
  )
}

/**
 * 得意スキル（2026-12-01 指示「会社で何の人材が強いとか書いてない」）。
 * 畳んだ行に出す。並べるのは「その会社だけ多い」技術で、全社に多い Java・SQL は出ない。
 * 倍率を添えるのは、営業が「ここに Ruby を頼めばいい」と判断できるようにするため。
 */
function StrongSkills({ p }: { p: AgentCompanyProfile }) {
  if (p.strong.length === 0) {
    return <div className="text-[10px] text-gray-400 mt-0.5">得意: 目立つスキルなし（全社平均に近い）</div>
  }
  return (
    <div className="flex flex-wrap items-center gap-1 mt-1">
      <span className="text-[10px] text-gray-400">得意</span>
      {p.strong.map(s => (
        <span
          key={s.skill}
          className="text-[10px] bg-indigo-50 text-indigo-700 rounded px-1.5 py-0.5"
          title={`この会社の人材の${s.pct}%が持つ（全社平均の${s.lift}倍）`}
        >
          {s.skill}
          <span className="ml-0.5 text-indigo-400">{s.lift}倍</span>
        </span>
      ))}
    </div>
  )
}

function AgentCompanyRow({
  company,
  stats,
  metaLabel,
  onUpdate,
}: {
  company: AgentCompany
  /** 取引先の傾向。まだ人材が1人も来ていない会社では undefined */
  stats?: AgentCompanyStats
  /** 並び替えの基準になっている値（日付順のときだけ入る） */
  metaLabel?: string | null
  onUpdate: (status: LicenseStatus, hakenNum?: string, shokaiNum?: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [status, setStatus] = useState<LicenseStatus>(company.license_status)
  const [hakenNum, setHakenNum] = useState(company.haken_number ?? '')
  const [shokaiNum, setShokaiNum] = useState(company.shokai_number ?? '')

  const handleSave = useCallback(() => {
    onUpdate(status, hakenNum || undefined, shokaiNum || undefined)
    setEditing(false)
  }, [status, hakenNum, shokaiNum, onUpdate])

  const statusOpt = LICENSE_STATUS_OPTIONS.find(o => o.value === company.license_status)

  return (
    <div className="border border-gray-100 rounded-lg overflow-hidden">
      <div
        className="flex items-center gap-2 px-3 py-2 hover:bg-gray-50 cursor-pointer min-w-0"
        onClick={() => setEditing(v => !v)}
      >
        <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0 ${
          company.license_status === 'haken' || company.license_status === 'both' ? 'bg-blue-100 text-blue-700' :
          company.license_status === 'shokai' ? 'bg-green-100 text-green-700' :
          company.license_status === 'none' ? 'bg-red-100 text-red-600' :
          company.license_status === 'notfound' ? 'bg-amber-100 text-amber-700' :
          'bg-gray-100 text-gray-500'
        }`}>
          {statusOpt?.label ?? '未確認'}
        </span>
        <div className="flex-1 min-w-0">
          <span className="text-xs font-medium text-gray-800 truncate block">{company.company_name ?? '（会社名不明）'}</span>
          <span className="text-[10px] text-gray-400">
            {company.domain}
            {metaLabel && <span className="ml-1.5 text-gray-300">{metaLabel}</span>}
          </span>
          {stats && <StatsLine s={stats} />}
          {company.profile && <StrongSkills p={company.profile} />}
        </div>
        {company.haken_number && (
          <span className="text-[10px] text-blue-600 shrink-0 hidden sm:block">{company.haken_number}</span>
        )}
        <ChevronDown size={12} className={`text-gray-300 shrink-0 transition-transform ${editing ? 'rotate-180' : ''}`} />
      </div>
      {editing && (
        <div className="border-t border-gray-100 px-3 py-3 bg-gray-50 space-y-2">
          {company.profile_memo && (
            <div className="bg-white border border-indigo-100 rounded px-2.5 py-2">
              <p className="text-[10px] font-medium text-indigo-700 mb-0.5">どんな人材を出してくるか（自動）</p>
              <p className="text-xs text-gray-700 leading-relaxed">{company.profile_memo}</p>
              {company.profile_at && (
                <p className="text-[10px] text-gray-400 mt-1">
                  {new Date(company.profile_at).toLocaleDateString('ja-JP')} 時点・控えの直近{company.profile?.days ?? 90}日から集計
                </p>
              )}
            </div>
          )}
          <div className="flex gap-2 flex-wrap">
            <select
              value={status}
              onChange={e => setStatus(e.target.value as LicenseStatus)}
              className="border border-gray-200 rounded px-2 py-1 text-xs"
            >
              {LICENSE_STATUS_OPTIONS.map(o => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>
          {(status === 'haken' || status === 'both') && (
            <input
              type="text"
              placeholder="派遣許可番号（例: 派13-123456）"
              value={hakenNum}
              onChange={e => setHakenNum(e.target.value)}
              className="w-full border border-gray-200 rounded px-2 py-1 text-xs"
            />
          )}
          {(status === 'shokai' || status === 'both') && (
            <input
              type="text"
              placeholder="職業紹介許可番号（例: 13-ユ123456）"
              value={shokaiNum}
              onChange={e => setShokaiNum(e.target.value)}
              className="w-full border border-gray-200 rounded px-2 py-1 text-xs"
            />
          )}
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="text-xs text-gray-400 hover:text-gray-600 px-2 py-1"
            >
              キャンセル
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="text-xs bg-blue-600 hover:bg-blue-700 text-white rounded px-3 py-1"
            >
              保存
            </button>
          </div>
          {company.verified_at && (
            <p className="text-[10px] text-gray-400">
              最終確認: {new Date(company.verified_at).toLocaleDateString('ja-JP')} by {company.verified_by}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

function AgentCompaniesContent() {
  const queryClient = useQueryClient()
  const [searchText, setSearchText] = useState('')
  const [filterStatus, setFilterStatus] = useState<LicenseStatus | 'all'>('all')
  const [sortKey, setSortKey] = useState<AgentSortKey>('newest')
  const [showAll, setShowAll] = useState(false)

  const { data: companies = [], isLoading } = useQuery({
    queryKey: ['agent-companies'],
    queryFn: fetchAllAgentCompanies,
  })

  // 取引先ごとの傾向。集計済みビューなので1社1行（約300行）しか返らない。
  // 取れなくても会社一覧は出す（傾向が消えるだけ）ので、失敗を画面全体の失敗にしない
  const { data: statsMap } = useQuery({
    queryKey: ['agent-company-stats'],
    queryFn: fetchAgentCompanyStats,
    staleTime: 5 * 60 * 1000,
  })

  const updateMutation = useMutation({
    mutationFn: ({ domain, status, hakenNum, shokaiNum }: { domain: string; status: LicenseStatus; hakenNum?: string; shokaiNum?: string }) =>
      updateAgentCompanyStatus(domain, {
        license_status: status,
        haken_number: hakenNum ?? null,
        shokai_number: shokaiNum ?? null,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['agent-companies'] }),
  })

  const filtered = useMemo(() => {
    const hit = companies.filter(c => {
      if (searchText && !c.company_name?.toLowerCase().includes(searchText.toLowerCase()) && !c.domain.includes(searchText)) return false
      if (filterStatus !== 'all' && c.license_status !== filterStatus) return false
      return true
    })
    return sortAgentCompanies(hit, sortKey)
  }, [companies, searchText, filterStatus, sortKey])
  const displayList = showAll ? filtered : filtered.slice(0, 30)

  const statusCounts = {
    unknown: companies.filter(c => c.license_status === 'unknown').length,
    haken: companies.filter(c => c.license_status === 'haken' || c.license_status === 'both').length,
    notfound: companies.filter(c => c.license_status === 'notfound').length,
    none: companies.filter(c => c.license_status === 'none').length,
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-400">
        メール送信元の会社一覧です。派遣免許の確認状況を手動で設定できます。
        「照合できず」は厚労省サイトで引けなかっただけで、免許が無いという意味ではありません。
      </p>

      {/* サマリー */}
      <div className="flex gap-2 text-xs flex-wrap">
        <span className="bg-gray-100 text-gray-600 rounded px-2 py-1">全 {companies.length} 社</span>
        <span className="bg-orange-50 text-orange-600 rounded px-2 py-1">未確認 {statusCounts.unknown}社</span>
        <span className="bg-blue-50 text-blue-700 rounded px-2 py-1">派遣可 {statusCounts.haken}社</span>
        <span className="bg-amber-50 text-amber-700 rounded px-2 py-1">照合できず {statusCounts.notfound}社</span>
        <span className="bg-red-50 text-red-600 rounded px-2 py-1">免許なし {statusCounts.none}社</span>
      </div>

      {/* フィルター */}
      <div className="flex gap-2 flex-wrap">
        <input
          type="text"
          placeholder="会社名・ドメインで検索"
          value={searchText}
          onChange={e => setSearchText(e.target.value)}
          className="border border-gray-200 rounded px-2 py-1 text-xs flex-1 min-w-0 max-w-48"
        />
        <select
          value={filterStatus}
          onChange={e => setFilterStatus(e.target.value as LicenseStatus | 'all')}
          className="border border-gray-200 rounded px-2 py-1 text-xs"
        >
          <option value="all">全ステータス</option>
          {LICENSE_STATUS_OPTIONS.map(o => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        {/* 並び替え。「要確認を先に」で照合できず・未確認を上から潰せる */}
        <select
          value={sortKey}
          onChange={e => setSortKey(e.target.value as AgentSortKey)}
          className="border border-gray-200 rounded px-2 py-1 text-xs"
          title="並び替え"
        >
          {AGENT_SORT_OPTIONS.map(o => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </div>

      {/* 一覧 */}
      {isLoading ? (
        <div className="flex items-center gap-2 text-sm text-gray-400 py-4">
          <Loader2 size={14} className="animate-spin" />読み込み中…
        </div>
      ) : (
        <div className="space-y-1">
          {displayList.map(company => (
            <AgentCompanyRow
              key={company.domain}
              company={company}
              stats={statsMap?.get(company.domain)}
              metaLabel={sortMetaLabel(company, sortKey)}
              onUpdate={(status, hakenNum, shokaiNum) =>
                updateMutation.mutate({ domain: company.domain, status, hakenNum, shokaiNum })
              }
            />
          ))}
          {!showAll && filtered.length > 30 && (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="w-full text-xs text-blue-600 hover:text-blue-800 py-2 text-center"
            >
              残り {filtered.length - 30} 社を表示
            </button>
          )}
          {filtered.length === 0 && (
            <p className="text-xs text-gray-400 py-4 text-center">該当する会社がありません</p>
          )}
        </div>
      )}
    </div>
  )
}

/** 人材ページヘッダーから呼び出すポップアップモーダル */
export function AgentCompaniesModal() {
  const [open, setOpen] = useState(false)

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 border border-gray-300 rounded-lg px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 transition-colors shrink-0"
        title="派遣・紹介会社の免許確認状況を管理"
      >
        <Building2 size={14} />
        会社管理
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center pt-16 px-4">
          {/* オーバーレイ */}
          <div
            className="absolute inset-0 bg-black/40"
            onClick={() => setOpen(false)}
          />
          {/* モーダル本体 */}
          <div className="relative bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[75vh] flex flex-col">
            {/* ヘッダー */}
            <div className="flex items-center gap-2 px-5 py-4 border-b border-gray-100">
              <Building2 size={16} className="text-blue-600 shrink-0" />
              <h2 className="text-base font-semibold text-gray-800 flex-1">派遣・紹介会社管理</h2>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1 rounded"
              >
                <X size={16} />
              </button>
            </div>
            {/* コンテンツ（スクロール可） */}
            <div className="overflow-y-auto flex-1 px-5 py-4">
              <AgentCompaniesContent />
            </div>
          </div>
        </div>
      )}
    </>
  )
}
