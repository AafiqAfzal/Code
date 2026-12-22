import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ClipboardList, Plus } from 'lucide-react'
import { db, logItemIds, type LessonLog } from '../db/schema'
import { groupLabel, mergeCandidates, rosterOf, useClasses, useGroups, useSettings, useStudents, useSubjects, useTeachingUnits } from '../components/hooks'
import { Badge, ConfirmButton, Field, Modal, PageHeader } from '../components/ui'
import { fmtDate, fullName, todayISO } from '../lib/format'
import { unloggedLessons, type ScheduleEntry } from '../lib/schedule'

// pevné sloupce seznamu: datum, hodina, předmět, skupina, téma, chybějící/tlačítko (v úzkém okně je téma na vlastním řádku)
const ROW = 'flex flex-wrap items-center gap-2 text-sm lg:grid lg:grid-cols-[6rem_2rem_7rem_9rem_minmax(0,1fr)_auto] xl:grid-cols-[6rem_2rem_10rem_9rem_minmax(0,1fr)_auto]'

type Draft = Omit<LessonLog, 'id'> & { id?: number }

export function LessonLogsPage() {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const settings = useSettings()
  const subjects = useSubjects()
  const groups = useGroups()
  const classes = useClasses()
  const students = useStudents()
  // filtr seznamu: předmět + třída/skupina ('g12' / 'c3'); pamatuje se v tomto prohlížeči
  const [filter, setFilterState] = useState<{ subjectId: number | ''; unit: string }>(() => {
    try { return { subjectId: '', unit: '', ...JSON.parse(localStorage.getItem('zapisyFiltr') ?? '{}') } } catch { return { subjectId: '', unit: '' } }
  })
  const setFilter = (f: { subjectId: number | ''; unit: string }) => { setFilterState(f); try { localStorage.setItem('zapisyFiltr', JSON.stringify(f)) } catch { /* ignore */ } }
  // nejnovější den nahoře, v rámci dne podle čísla hodiny (zápisy bez čísla na konci dne)
  const logsRaw = useLiveQuery(async () => (await db.lessonLogs.toArray()).sort((a, b) => b.date.localeCompare(a.date) || (a.lessonNumber ?? 99) - (b.lessonNumber ?? 99)), [])
  const logs = logsRaw ?? []
  const slots = useLiveQuery(() => db.timetable.toArray(), [])
  const changes = useLiveQuery(() => db.timetableChanges.toArray(), [])
  const schoolHolidays = useLiveQuery(() => db.schoolHolidays.toArray(), [])
  const [showMissing, setShowMissing] = useState(false)
  // od kdy nezapsané hodiny hledat (např. od změny rozvrhu); výchozí je začátek školního roku
  const [missingSince, setMissingSinceState] = useState(() => { try { return localStorage.getItem('nezapsaneOd') ?? '' } catch { return '' } })
  const setMissingSince = (d: string) => { setMissingSinceState(d); try { localStorage.setItem('nezapsaneOd', d) } catch { /* ignore */ } }
  const plansRaw = useLiveQuery(() => db.plans.toArray(), [])
  const planItemsRaw = useLiveQuery(() => db.planItems.orderBy('order').toArray(), [])
  const plans = plansRaw ?? []
  const planItems = planItemsRaw ?? []
  const [draft, setDraft] = useState<Draft | null>(null)
  const prefilledFor = useRef('')
  const units = useTeachingUnits(draft?.subjectId)
  useEffect(() => {
    if (!draft || draft.groupId || draft.classId) return
    const first = units.groups[0] ? { groupId: units.groups[0].id } : units.classes[0] ? { classId: units.classes[0].id } : null
    if (first) setDraft({ ...draft, ...first })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.subjectId, units.groups.length, units.classes.length])

  const newDraft = (init: Partial<Draft> = {}): Draft => ({
    date: todayISO(), subjectId: settings?.defaultSubjectId ?? subjects[0]?.id ?? 0, topic: '', absentStudentIds: [], ...init,
  })
  /** Nový zápis předvyplněný dalším neodškrtnutým tématem z tematického plánu (ne u suplování a kroužků) */
  const openPrefilled = (base: Draft) => {
    const next = relevantPlanItems(base).find((i) => !i.done)
    setDraft(next ? { ...base, planItemId: next.id, planItemIds: [next.id], topic: next.text } : base)
  }
  // Otevření z přehledu ("Zapsat hodinu")
  useEffect(() => {
    const key = params.toString()
    if (!params.get('lesson') || prefilledFor.current === key || !plansRaw || !planItemsRaw) return
    prefilledFor.current = key
    const extra = (params.get('extra') ?? '').split(',').map(Number).filter(Boolean)
    const subst = params.get('subst') === '1'
    openPrefilled(newDraft({
      date: params.get('date') || todayISO(), subjectId: Number(params.get('subjectId')) || settings?.defaultSubjectId || subjects[0]?.id || 0,
      groupId: Number(params.get('groupId')) || undefined, classId: Number(params.get('classId')) || undefined, lessonNumber: Number(params.get('lesson')) || undefined,
      extraGroupIds: extra.length ? extra : undefined, kind: subst ? 'suplovani' : undefined, subjectName: subst ? params.get('subjectName') || undefined : undefined,
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, plansRaw, planItemsRaw])

  // Otevření hotového zápisu z přehledu ("Upravit zápis"); po uložení i zrušení se vrátí na přehled
  const editId = Number(params.get('edit')) || undefined
  useEffect(() => {
    if (!editId) return
    let cancelled = false
    db.lessonLogs.get(editId).then((l) => { if (l && !cancelled) setDraft({ ...l }) })
    return () => { cancelled = true }
  }, [editId])
  const closeDraft = () => { setDraft(null); if (editId) navigate('/', { replace: true }) }

  const roster = (d: Draft) => rosterOf(students, groups, d)
  const groupName = (l: { groupId?: number; classId?: number; extraGroupIds?: number[] }) => {
    const base = groups.find((g) => g.id === l.groupId)?.name ?? classes.find((c) => c.id === l.classId)?.name ?? ''
    const extra = (l.extraGroupIds ?? []).map((id) => groups.find((g) => g.id === id)?.name).filter(Boolean)
    return extra.length ? `${base} + ${extra.join(' + ')}` : base
  }
  const mergeable = (d: Draft) => mergeCandidates(groups, { groupId: d.groupId, subjectId: d.subjectId, selected: d.extraGroupIds })
  // ke které třídě patří skupina (podle tříd jejích žáků) – aby filtr třídy ukázal i zápisy jejích skupin
  const groupClassIds = (gid?: number) => {
    const g = groups.find((x) => x.id === gid)
    return new Set(g ? students.filter((st) => g.studentIds.includes(st.id)).map((st) => st.classId) : [])
  }
  // i skupiny kolegů (spojené hodiny, kdy jsem učila i jejich žáky)
  const filterGroups = groups.filter((g) => !filter.subjectId || !g.subjectId || g.subjectId === filter.subjectId)
  // zapamatovaná skupina/třída mezitím mohla zaniknout → filtr nepoužít
  const unitExists = filter.unit.startsWith('g') ? groups.some((g) => g.id === Number(filter.unit.slice(1))) : classes.some((c) => c.id === Number(filter.unit.slice(1)))
  const matchesUnit = (l: Pick<LessonLog, 'groupId' | 'classId' | 'extraGroupIds'>) => {
    if (!filter.unit || !unitExists) return true
    const id = Number(filter.unit.slice(1))
    if (filter.unit.startsWith('g')) return l.groupId === id || !!l.extraGroupIds?.includes(id)
    return l.classId === id || [l.groupId, ...(l.extraGroupIds ?? [])].some((gid) => gid != null && groupClassIds(gid).has(id))
  }
  const visible = logs.filter((l) => (!filter.subjectId || l.subjectId === filter.subjectId) && matchesUnit(l))

  const yearStart = settings?.yearStart ?? ''
  const missingFrom = missingSince > yearStart ? missingSince : yearStart
  const subjectIdOf = (e: ScheduleEntry) => e.subjectId ?? (e.kind === 'suplovani' ? undefined : settings?.defaultSubjectId)
  const missing = logsRaw && slots && changes && schoolHolidays && missingFrom
    ? unloggedLessons({ from: missingFrom, now: new Date(), slots, changes, holidays: schoolHolidays, logs }).filter((e) => (!filter.subjectId || subjectIdOf(e) === filter.subjectId) && matchesUnit(e))
    : []
  const logMissing = (e: ScheduleEntry & { date: string }) => openPrefilled(newDraft({
    date: e.date, lessonNumber: e.lessonNumber || undefined, groupId: e.groupId, classId: e.classId, extraGroupIds: e.extraGroupIds,
    ...(subjectIdOf(e) ? { subjectId: subjectIdOf(e) } : {}),
    ...(e.kind === 'suplovani' ? { kind: 'suplovani' as const, subjectName: e.change?.title?.trim() || undefined } : {}),
  }))

  /**
   * Zápis už na téma plánu neodkazuje (přepojen na jiné téma nebo smazán): když na téma
   * neodkazuje ani jiný zápis a bylo odškrtnuté tímto zápisem, odškrtnutí se zruší;
   * jinak se datum odškrtnutí posune na nejstarší zbývající zápis.
   */
  const releasePlanItem = async (itemId: number, log: { id?: number; date: string }) => {
    const item = await db.planItems.get(itemId)
    if (!item?.done) return
    const others = await db.lessonLogs.filter((l) => logItemIds(l).includes(itemId) && l.id !== log.id).toArray()
    if (others.length) await db.planItems.update(itemId, { doneDate: others.map((l) => l.date).sort()[0] })
    else if (item.doneDate === log.date) await db.planItems.update(itemId, { done: false, doneDate: undefined })
  }
  const save = async () => {
    if (!draft) return
    if (!draft.topic.trim()) { alert('Vyplňte probrané učivo.'); return }
    const ids = logItemIds(draft)
    const { id, ...rest } = draft
    // planItemId = první téma (kvůli starším zálohám), planItemIds = všechna témata hodiny
    const data = { ...rest, planItemIds: ids.length ? ids : undefined, planItemId: ids[0] }
    const before = id ? await db.lessonLogs.get(id) : undefined
    if (id) await db.lessonLogs.update(id, data)
    else await db.lessonLogs.add(data)
    // témata, která ze zápisu ubyla, se případně odškrtnou zpět
    for (const old of before ? logItemIds(before) : []) if (!ids.includes(old)) await releasePlanItem(old, before!)
    for (const itemId of ids) {
      // téma se může probírat víckrát – datum odškrtnutí zůstává první hodina, další data se berou ze zápisů
      const item = await db.planItems.get(itemId)
      const first = item?.done && item.doneDate && item.doneDate < draft.date ? item.doneDate : draft.date
      await db.planItems.update(itemId, { done: true, doneDate: first })
    }
    closeDraft()
  }
  const relevantPlanItems = (d: Draft) => {
    // suplování se do tematického plánu nezapisuje
    if (d.kind === 'suplovani') return []
    const g = groups.find((x) => x.id === d.groupId)
    // kroužek (skupina napříč ročníky) tematický plán nemá
    if (g && g.gradeLevel === 0) return []
    const cls = classes.find((x) => x.id === d.classId)
    const grade = g?.gradeLevel ?? cls?.gradeLevel
    const relPlans = plans.filter((p) => (!p.subjectId || p.subjectId === d.subjectId) && (!p.gradeLevel || !grade || p.gradeLevel === grade) && (!p.groupId || p.groupId === d.groupId))
    return planItems.filter((i) => relPlans.some((p) => p.id === i.planId) && i.level > 0)
  }

  return (
    <div>
      <PageHeader title="Zápisy z hodin" subtitle="Co se probralo, kdo chyběl, domácí úkoly" actions={
        <>
          <select className="input w-auto" value={filter.subjectId} onChange={(e) => {
            const subjectId = Number(e.target.value) || ''
            // skupina jiného předmětu by po změně předmětu nedávala smysl
            const g = filter.unit.startsWith('g') ? groups.find((x) => x.id === Number(filter.unit.slice(1))) : undefined
            setFilter({ subjectId, unit: g && subjectId && g.subjectId && g.subjectId !== subjectId ? '' : filter.unit })
          }}><option value="">Všechny předměty</option>{subjects.map((sub) => <option key={sub.id} value={sub.id}>{sub.name}</option>)}</select>
          <select className="input w-auto" value={filter.unit} onChange={(e) => setFilter({ ...filter, unit: e.target.value })}>
            <option value="">Všechny třídy a skupiny</option>
            {classes.length > 0 && <optgroup label="Třídy">{classes.map((c) => <option key={c.id} value={`c${c.id}`}>{c.name}</option>)}</optgroup>}
            {filterGroups.length > 0 && <optgroup label="Skupiny">{filterGroups.map((g) => <option key={g.id} value={`g${g.id}`}>{groupLabel(g)}</option>)}</optgroup>}
          </select>
          <button className={showMissing ? 'btn-primary' : 'btn-secondary'} aria-pressed={showMissing} title="Hodiny, které podle rozvrhu proběhly, ale nemají zápis" onClick={() => setShowMissing(!showMissing)}><ClipboardList size={16} /> Nezapsané hodiny ({missing.length})</button>
          <button className="btn-primary" onClick={() => setDraft(newDraft())}><Plus size={16} /> Nový zápis</button>
        </>
      } />
      {showMissing && (
        <div className="card">
          <div className="px-4 py-2 border-b border-slate-200 text-xs text-slate-500 flex flex-wrap items-center gap-x-4 gap-y-1">
            <label className="flex items-center gap-2">Od data <input type="date" className="input w-auto" value={missingFrom} min={yearStart} max={todayISO()} onChange={(e) => setMissingSince(e.target.value)} /></label>
            <span className="flex-1">Podle rozvrhu, bez odpadlých hodin, svátků a prázdnin. Pokud hodina odpadla, označte ji v Rozvrhu a odsud zmizí.</span>
            {(filter.subjectId || filter.unit) && <button className="text-blue-700 hover:underline" onClick={() => setFilter({ subjectId: '', unit: '' })}>Zrušit filtr</button>}
            <button className="text-blue-700 hover:underline" onClick={() => setShowMissing(false)}>Zpět na zápisy</button>
          </div>
          {missing.length === 0 && <div className="card-body text-sm text-slate-500">{slots?.length ? 'Všechny hodiny jsou zapsané.' : 'Nejdřív vyplňte rozvrh, podle něj se nezapsané hodiny hledají.'}</div>}
          <ul className="divide-y divide-slate-100">
            {missing.map((e) => (
              <li key={`${e.date}-${e.slot ? `s${e.slot.id}` : `z${e.change?.id}`}`} className={`px-4 py-2 hover:bg-slate-50 ${ROW}`}>
                <span className="text-slate-500 w-24">{fmtDate(e.date, 'EE d. M.')}</span>
                <span className="text-slate-400 text-xs">{e.lessonNumber}. h</span>
                <span>{e.kind === 'suplovani' ? <Badge className="bg-amber-100 text-amber-900">Supl. {e.change?.title?.trim() || subjects.find((s) => s.id === e.subjectId)?.abbreviation}</Badge>
                  : e.kind === 'krouzek' ? <Badge className="bg-purple-100 text-purple-800">Kroužek</Badge>
                  : <Badge className="bg-blue-100 text-blue-800">{subjects.find((s) => s.id === subjectIdOf(e))?.abbreviation}</Badge>}</span>
                <span className="font-medium flex-1 lg:col-span-2">{e.kind === 'krouzek' ? e.title || groupName(e) : groupName(e)}</span>
                <button className="btn-primary btn-sm" onClick={() => logMissing(e)}>Zapsat hodinu</button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!showMissing && <div className="card">
        {(filter.subjectId || filter.unit) && logs.length > 0 && <div className="px-4 py-2 border-b border-slate-200 text-xs text-slate-500 flex justify-between"><span>Zobrazeno {visible.length} z {logs.length} zápisů</span><button className="text-blue-700 hover:underline" onClick={() => setFilter({ subjectId: '', unit: '' })}>Zrušit filtr</button></div>}
        {visible.length === 0 && <div className="card-body text-sm text-slate-500">{logs.length ? 'Pro tento výběr nejsou žádné zápisy.' : 'Zatím žádné zápisy.'}</div>}
        <ul className="divide-y divide-slate-100">
          {visible.map((l) => (
            <li key={l.id} className="px-4 py-3 hover:bg-slate-50 cursor-pointer" onClick={() => setDraft({ ...l })}>
              <div className={ROW}>
                <span className="text-slate-500 w-24">{fmtDate(l.date, 'EE d. M.')}</span>
                <span className="text-slate-400 text-xs">{l.lessonNumber ? `${l.lessonNumber}. h` : ''}</span>
                <span>{l.kind === 'suplovani' ? <Badge className="bg-amber-100 text-amber-900">Supl. {l.subjectName || subjects.find((s) => s.id === l.subjectId)?.abbreviation}</Badge> : <Badge className="bg-blue-100 text-blue-800">{subjects.find((s) => s.id === l.subjectId)?.abbreviation}</Badge>}</span>
                <span className="font-medium">{groupName(l)}</span>
                <span className="order-1 w-full lg:order-none lg:w-auto">{l.topic}</span>
                <span className="text-xs text-red-600 ml-auto lg:w-16 lg:text-right">{l.absentStudentIds.length > 0 && `chybí ${l.absentStudentIds.length}`}</span>
                {(l.homework || l.note) && <div className="order-2 w-full text-xs text-slate-500 lg:order-none lg:col-start-5">{l.homework && <span>DÚ: {l.homework} </span>}{l.note && <span>· {l.note}</span>}</div>}
              </div>
            </li>
          ))}
        </ul>
      </div>}

      <Modal open={!!draft} onClose={() => closeDraft()} title={draft?.kind === 'suplovani' ? `${draft.id ? 'Upravit' : 'Nový'} zápis ze suplování` : draft?.id ? 'Upravit zápis' : 'Nový zápis z hodiny'} wide>
        {draft && (
          <div className="grid gap-4 md:grid-cols-[1fr_260px]">
            <div className="space-y-3">
              <div className="grid grid-cols-4 gap-3">
                <Field label="Datum"><input type="date" className="input" value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} /></Field>
                <Field label="Hodina"><input type="number" min={1} max={8} className="input" value={draft.lessonNumber ?? ''} onChange={(e) => setDraft({ ...draft, lessonNumber: Number(e.target.value) || undefined })} /></Field>
                {draft.kind === 'suplovani'
                  ? <Field label="Předmět (suplování)"><input className="input" value={draft.subjectName ?? ''} onChange={(e) => setDraft({ ...draft, subjectName: e.target.value || undefined })} placeholder={subjects.find((s) => s.id === draft.subjectId)?.name ?? 'např. Matematika'} /></Field>
                  : <Field label="Předmět"><select className="input" value={draft.subjectId} onChange={(e) => setDraft({ ...draft, subjectId: Number(e.target.value), groupId: undefined, classId: undefined, extraGroupIds: undefined, absentStudentIds: [] })}>{subjects.map((s) => <option key={s.id} value={s.id}>{s.abbreviation}</option>)}</select></Field>}
                <Field label="Skupina / třída">
                  <select className="input" value={draft.groupId ? `g${draft.groupId}` : draft.classId ? `c${draft.classId}` : ''} onChange={(e) => { const v = e.target.value; setDraft({ ...draft, groupId: v.startsWith('g') ? Number(v.slice(1)) : undefined, classId: v.startsWith('c') ? Number(v.slice(1)) : undefined, absentStudentIds: [] }) }}>
                    <option value="">—</option>
                    {units.groups.length > 0 && <optgroup label="Skupiny">{units.groups.map((g) => <option key={g.id} value={`g${g.id}`}>{g.name}</option>)}</optgroup>}
                    {units.classes.length > 0 && <optgroup label="Třídy">{units.classes.map((c) => <option key={c.id} value={`c${c.id}`}>{c.name}</option>)}</optgroup>}
                    {draft.groupId && !units.groups.some((g) => g.id === draft.groupId) && <option value={`g${draft.groupId}`}>{groups.find((g) => g.id === draft.groupId)?.name}</option>}
                    {draft.classId && !units.classes.some((c) => c.id === draft.classId) && <option value={`c${draft.classId}`}>{classes.find((c) => c.id === draft.classId)?.name}</option>}
                  </select>
                </Field>
              </div>
              {draft.groupId && (
                <Field label="Spojené skupiny (žáci navíc v docházce)">
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                    {mergeable(draft).map((g) => <label key={g.id} className="flex items-center gap-1"><input type="checkbox" checked={(draft.extraGroupIds ?? []).includes(g.id)} onChange={(e) => { const cur = draft.extraGroupIds ?? []; const ids = e.target.checked ? [...cur, g.id] : cur.filter((x) => x !== g.id); setDraft({ ...draft, extraGroupIds: ids.length ? ids : undefined }) }} /> {groupLabel(g)}</label>)}
                    {mergeable(draft).length === 0 && <span className="text-xs text-slate-400">Žádná jiná skupina tohoto předmětu v ročníku.</span>}
                  </div>
                </Field>
              )}
              {draft.kind === 'suplovani' && <label className="flex items-center gap-2 text-xs text-slate-500"><input type="checkbox" checked onChange={() => setDraft({ ...draft, kind: undefined, subjectName: undefined })} /> Suplování – bez vazby na tematický plán (odškrtněte, pokud jde o vaši běžnou hodinu)</label>}
              <Field label="Probrané učivo">
                <input className="input" autoFocus list="plan-topics" value={draft.topic} onChange={(e) => setDraft({ ...draft, topic: e.target.value })} placeholder="Např. Present simple – otázky" />
              </Field>
              {relevantPlanItems(draft).length > 0 && (
                <Field label="Témata z tematického plánu (lze vybrat víc)">
                  {(() => {
                    const sel = logItemIds(draft)
                    const textOf = (ids: number[]) => ids.map((x) => planItems.find((i) => i.id === x)?.text ?? '').filter(Boolean).join('; ')
                    // probrané učivo se doplní samo, dokud ho nepřepíšete vlastním textem
                    const setItems = (ids: number[]) => setDraft({ ...draft, planItemIds: ids, planItemId: ids[0], topic: !draft.topic.trim() || draft.topic === textOf(sel) ? textOf(ids) : draft.topic })
                    const count = (itemId: number) => logs.filter((l) => logItemIds(l).includes(itemId) && l.id !== draft.id).length
                    return (
                      <div className="space-y-1.5">
                        {sel.map((x) => { const it = planItems.find((i) => i.id === x); return (
                          <div key={x} className="flex items-center gap-2 rounded border border-green-200 bg-green-50 px-2 py-1 text-sm">
                            <span className="flex-1">{it?.month ? <span className="text-xs text-slate-500">[{it.month}] </span> : null}{it?.text ?? 'smazané téma'}</span>
                            <button type="button" className="text-slate-400 hover:text-red-600" title="Odebrat téma" onClick={() => setItems(sel.filter((y) => y !== x))}>×</button>
                          </div>
                        ) })}
                        <select className="input" value="" onChange={(e) => { const x = Number(e.target.value); if (x && !sel.includes(x)) setItems([...sel, x]) }}>
                          <option value="">{sel.length ? '+ přidat další téma…' : '— vyberte téma z plánu —'}</option>
                          {relevantPlanItems(draft).filter((i) => !sel.includes(i.id)).map((i) => { const n = count(i.id); return <option key={i.id} value={i.id}>{i.done ? '✓ ' : ''}{n > 1 ? `(${n}×) ` : ''}{i.month ? `[${i.month}] ` : ''}{i.text}</option> })}
                        </select>
                      </div>
                    )
                  })()}
                </Field>
              )}
              <Field label="Domácí úkol"><input className="input" value={draft.homework ?? ''} onChange={(e) => setDraft({ ...draft, homework: e.target.value })} /></Field>
              <Field label="Poznámka (průběh hodiny, chování, co dokončit příště…)"><textarea className="input" rows={4} value={draft.note ?? ''} onChange={(e) => setDraft({ ...draft, note: e.target.value })} /></Field>
              <div className="flex justify-between pt-2">
                {draft.id ? <ConfirmButton onConfirm={async () => { const before = await db.lessonLogs.get(draft.id!); await db.lessonLogs.delete(draft.id!); if (before) for (const x of logItemIds(before)) await releasePlanItem(x, before); closeDraft() }}>Smazat</ConfirmButton> : <span />}
                <div className="flex gap-2"><button className="btn-secondary" onClick={() => closeDraft()}>Zrušit</button><button className="btn-primary" onClick={save}>Uložit</button></div>
              </div>
            </div>
            <div>
              <div className="label">Chybějící žáci ({draft.absentStudentIds.length})</div>
              <div className="max-h-96 overflow-y-auto rounded border border-slate-200 p-2 text-sm">
                {roster(draft).length === 0 && <span className="text-slate-400">Vyberte skupinu.</span>}
                {roster(draft).map((s) => (
                  <label key={s.id} className="flex items-center gap-2 py-0.5">
                    <input type="checkbox" checked={draft.absentStudentIds.includes(s.id)} onChange={(e) => setDraft({ ...draft, absentStudentIds: e.target.checked ? [...draft.absentStudentIds, s.id] : draft.absentStudentIds.filter((x) => x !== s.id) })} />
                    <span className={draft.absentStudentIds.includes(s.id) ? 'line-through text-red-600' : ''}>{fullName(s)}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
