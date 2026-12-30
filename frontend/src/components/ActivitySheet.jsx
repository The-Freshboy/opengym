import { useRef, useState } from 'react'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { t } from '../lib/i18n.js'
import { fmtDate, fmtNum, todayISO, uid } from '../lib/format.js'
import { NOTE_MAX } from '../lib/history.js'
import { tappable, useSheetKeyboard } from '../lib/use-sheet-keyboard.js'
import { SPORTS, SPORT_LABEL, SPORT_ICON, SPORT_PRESETS, ACTIVITY_MIN_MAX, activitiesOf, withActivity, activityName } from '../lib/activities.js'
import DateField from './DateField.jsx'
import Icon from './Icon.jsx'
import { Button, Stepper } from './ui.jsx'

// Activities (lib/activities.js): a run, a ride, a padel match. Most arrive by themselves from
// Apple Health or Health Connect, or from an import; this sheet logs one by hand (web, no watch)
// and opens an existing one to fix or remove. Opened from History and a day in the calendar.

const SOURCE_LINE = {
  hc: 'From Health Connect',
  ah: 'From Apple Health',
  import: 'From an import',
  or: 'From openRunning',
  garmin: 'From Garmin Connect',
}

const clock = sec => `${Math.floor(Math.round(sec) / 60)}:${String(Math.round(sec) % 60).padStart(2, '0')}`
const pace = sec => `${clock(sec)} /km`

function GarminSummary({ metrics }) {
  if (!metrics) return null
  const m = metrics
  const rows = [
    ['Distance', m.distanceM, v => `${(v / 1000).toFixed(2)} km`],
    ['Duration', m.durationSec, clock], ['Moving time', m.movingSec, clock],
    ['Average pace', m.avgPaceSecPerKm, pace], ['Average heart rate', m.avgHrBpm, v => `${v} bpm`],
    ['Maximum heart rate', m.maxHrBpm, v => `${v} bpm`], ['Average cadence', m.avgCadenceSpm, v => `${v} spm`],
    ['Maximum cadence', m.maxCadenceSpm, v => `${v} spm`], ['Elevation gain', m.elevationGainM, v => `${v} m`],
    ['Calories', m.caloriesKcal, v => `${v} kcal`], ['Aerobic training effect', m.aerobicTrainingEffect, String],
    ['Anaerobic training effect', m.anaerobicTrainingEffect, String],
    ['Running time', m.runSec, clock], ['Running pace', m.runPaceSecPerKm, pace],
    ['Walking time', m.walkSec, clock], ['Walking pace', m.walkPaceSecPerKm, pace],
    ['Running intervals', m.runCount, String], ['Walking intervals', m.walkCount, String],
    ...Array.from({ length: 5 }, (_, i) => [`Heart rate zone ${i + 1}`, m[`zone${i + 1}Sec`], clock]),
  ].filter(([, v]) => v != null)
  return <section style={{ margin: '16px 0' }} aria-label={t('Garmin metrics')}>
    <h4>{t('Garmin metrics')}</h4>
    {rows.map(([label, value, format]) => <div key={label} className="row" style={{ justifyContent: 'space-between', gap: 12, padding: '5px 0' }}><span className="muted">{t(label)}</span><strong>{format(value)}</strong></div>)}
  </section>
}

// Distances in the profile's unit: km, or miles next to lb.
const MI = 1.609344
export const distText = (S, km) => (S?.unit === 'lb' ? t('{0} mi', fmtNum(Math.round(km / MI * 10) / 10)) : t('{0} km', fmtNum(Math.round(km * 10) / 10)))

function ActivityLog({ id = null, day = null, close }) {
  const S = useStore(s => s.S)
  const update = useStore(s => s.update)
  const toast = useUI(s => s.toast)
  const had = id ? activitiesOf(S).find(a => a.id === id) : null
  const [sport, setSport] = useState(had?.sport || 'run')
  const [min, setMin] = useState(had?.min || SPORT_PRESETS[1])
  const [d, setD] = useState(had?.d || day || todayISO())
  const [note, setNote] = useState(had?.note || '')
  const noteRef = useRef(null)
  const onNoteFocus = useSheetKeyboard(noteRef)
  const save = () => {
    if (!(min >= 1) || d > todayISO()) return
    update(s => { s.activities = withActivity(s.activities, id || 'm' + uid(), { ...(had || {}), d, sport, min, note: note.trim().slice(0, NOTE_MAX), src: had?.src || 'manual' }) })
    close()
    toast(had ? t('Saved') : t('{0} logged. Your legs have opinions.', t(SPORT_LABEL[sport])))
  }
  const remove = () => {
    update(s => { s.activities = withActivity(s.activities, id, null) })
    close()
    toast(t('Activity removed'))
  }
  return <>
    <h3>{had ? t('Edit activity') : t('Log an activity')}</h3>
    <div className="muted small" style={{ marginBottom: 12 }}>
      {had && SOURCE_LINE[had.src] ? t(SOURCE_LINE[had.src]) + '. ' : ''}
      {t('Sport outside the gym. It shows in your history and calendar and tires the muscles it used, but adds no sets.')}
    </div>
    <div className="chips rec-kinds" role="radiogroup" aria-label={t('Sport')} style={{ margin: '0 0 12px', flexWrap: 'wrap' }}>
      {SPORTS.map(k => <button key={k} type="button" role="radio" aria-checked={sport === k}
        className={'chip nocap ichip' + (sport === k ? ' on' : '')} onClick={() => setSport(k)}>
        <Icon name={SPORT_ICON[k]} />{t(SPORT_LABEL[k])}</button>)}
    </div>
    <div className="small muted" style={{ marginBottom: 6 }}>{t('How long')}</div>
    <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
      {SPORT_PRESETS.map(m => <button key={m} type="button" className={'chip nocap' + (min === m ? ' on' : '')}
        aria-pressed={min === m} onClick={() => setMin(m)}>{t('{0} min', m)}</button>)}
      <Stepper value={min} min={1} max={ACTIVITY_MIN_MAX} step={5} decimal={false} onChange={setMin} unit={t('min')} ariaLabel={t('Minutes')} />
    </div>
    <label className="measure-date">
      <span>{t('Date')}</span>
      <DateField value={d} max={todayISO()} onChange={setD} label={t('Date')} />
    </label>
    <GarminSummary metrics={had?.garminMetrics} />
    <textarea ref={noteRef} className="input" rows={2} maxLength={NOTE_MAX} value={note}
      placeholder={t('How was it? (optional)')} onFocus={onNoteFocus} onChange={e => setNote(e.target.value)} />
    <div style={{ height: 16 }} />
    <Button variant="primary" icon="check" onClick={save} disabled={!(min >= 1)}>{t('Save')}</Button>
    {had && <><div style={{ height: 8 }} /><Button variant="ghost" icon="trash" onClick={remove}>{t('Remove')}</Button></>}
  </>
}

/** Log a new activity (on `day`, else today), or open the one with `id`. */
export const activitySheet = ({ id = null, day = null } = {}) =>
  useUI.getState().openSheet(close => <ActivityLog id={id} day={day} close={close} />)

/** One activity as a list row, the way History lists a workout. */
export function ActivityRow({ a, showDate = true }) {
  const S = useStore(s => s.S)
  return <div className="item act-row" data-activity={a.id} {...tappable(() => activitySheet({ id: a.id }))}>
    <span className="lrow-i act-i" aria-hidden="true" style={{ width: 34, height: 34, borderRadius: 8, fontSize: 19 }}><Icon name={SPORT_ICON[a.sport] || 'flag'} /></span>
    <div className="grow"><div className="tt">{activityName(a, t)}</div>
      <div className="ss">{[showDate ? fmtDate(a.d, true) : null, t('{0} min', a.min), a.km ? distText(S, a.km) : null, a.note].filter(Boolean).join(' · ')}</div></div>
    <Icon name="chevronRight" className="chev" />
  </div>
}
