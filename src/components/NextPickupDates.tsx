import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { supabase } from '@/integrations/supabase/client';
import { getTodayArgentina } from '@/lib/argentinaTimezone';

export interface PickupDateChip {
  date: string;
  enabled: boolean;
  reason?: string | null;
}

function nextCalendarDate(value: string): string {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export async function collectPickupDates(
  minDate: string,
  blockedDates: Record<string, string | null>,
  isFull: (date: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<PickupDateChip[]> {
  const chips: PickupDateChip[] = [];
  let date = minDate;
  let enabled = 0;
  while (enabled < 7) {
    if (signal?.aborted) throw new Error('Revisión de fechas cancelada');
    const candidates: PickupDateChip[] = [];
    for (let index = 0; index < 7 - enabled; index++) {
      candidates.push({ date, enabled: !(date in blockedDates), reason: blockedDates[date] });
      date = nextCalendarDate(date);
    }
    const results = await Promise.all(candidates.map(async candidate => {
      if (!candidate.enabled) return candidate;
      return await isFull(candidate.date) ? null : candidate;
    }));
    if (signal?.aborted) throw new Error('Revisión de fechas cancelada');
    for (const candidate of results) {
      if (!candidate) continue;
      chips.push(candidate);
      if (candidate.enabled) enabled++;
    }
  }
  // Only annotations inside the range ending at the seventh enabled date belong in the row.
  const lastDate = chips.filter(chip => chip.enabled).at(-1)?.date;
  return chips.filter(chip => !lastDate || chip.date <= lastDate);
}

export async function loadPickupDates(minDate: string, signal: AbortSignal): Promise<PickupDateChip[]> {
  const { data, error } = await supabase.from('blocked_dates').select('date, reason').gte('date', getTodayArgentina()).abortSignal(signal);
  if (error) throw error;
  const blocked: Record<string, string | null> = {};
  for (const entry of data || []) blocked[entry.date] = entry.reason;
  return collectPickupDates(minDate, blocked, async date => {
    const { data: full, error: fullError } = await supabase.rpc('is_date_full', { _date: date }).abortSignal(signal);
    if (fullError || typeof full !== 'boolean') throw fullError || new Error('No pude revisar las fechas');
    return full;
  }, signal);
}

export default function NextPickupDates({ minDate, value, onSelect, children, loadDates = loadPickupDates }: {
  minDate: string;
  value: string;
  onSelect?: (date: string) => void;
  children: ReactNode;
  loadDates?: typeof loadPickupDates;
}) {
  const [chips, setChips] = useState<PickupDateChip[] | null>(null);
  const [highlight, setHighlight] = useState(false);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setChips(null);
    // A slow or failed check must never prevent use of the original picker.
    const timeout = setTimeout(() => { controller.abort(); if (!cancelled) setChips([]); }, 8000);
    loadDates(minDate, controller.signal).then(dates => {
      if (!cancelled && !controller.signal.aborted) setChips(dates);
    }).catch(() => { if (!cancelled) setChips([]); }).finally(() => clearTimeout(timeout));
    return () => { cancelled = true; controller.abort(); clearTimeout(timeout); };
  }, [minDate, loadDates]);

  useEffect(() => () => { if (highlightTimer.current) clearTimeout(highlightTimer.current); }, []);

  const choose = (date: string) => {
    if (!onSelect) return;
    onSelect(date);
    setHighlight(true);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlight(false), 600);
  };

  const ready = Boolean(chips?.length);
  return (
    <div className="min-w-0">
      <div className="relative">
        {children}
        <span aria-hidden="true" className={`pointer-events-none absolute inset-0 rounded-xl ring-2 ring-dusty-pink transition-opacity duration-300 motion-reduce:transition-none motion-reduce:hidden ${highlight ? 'opacity-100' : 'opacity-0'}`} />
      </div>
      <div className="h-24 min-w-0 overflow-hidden" aria-hidden={ready ? undefined : true}>
        <div className={`pt-2 ${ready ? '' : 'invisible'}`}>
          <p className="text-xs font-semibold text-espresso">Próximas fechas para retirar</p>
          <p className="text-xs text-warm-gray">fechas habilitadas</p>
          <div role="group" aria-label="fechas habilitadas" className="flex max-w-full gap-2 overflow-x-auto py-2 px-0.5">
            {chips?.map(chip => {
              const date = new Date(`${chip.date}T12:00:00Z`);
              const parts = new Intl.DateTimeFormat('es-AR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'America/Argentina/Buenos_Aires' }).formatToParts(date);
              const weekday = (parts.find(part => part.type === 'weekday')?.value || '').replace(/\./g, '');
              const label = `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${parts.find(part => part.type === 'day')?.value} ${(parts.find(part => part.type === 'month')?.value || '').replace(/\./g, '')}`;
              const fullLabel = new Intl.DateTimeFormat('es-AR', { dateStyle: 'full', timeZone: 'America/Argentina/Buenos_Aires' }).format(date);
              if (!chip.enabled) return <span key={chip.date} title={chip.reason || 'No tomamos pedidos para esa fecha'} aria-label={`${fullLabel}: ${chip.reason || 'No tomamos pedidos para esa fecha'}`} className="inline-flex h-9 max-w-48 shrink-0 items-center gap-1 rounded-full bg-muted px-3 text-xs text-warm-gray"><span>{label}</span>{chip.reason && <span className="truncate">· {chip.reason}</span>}</span>;
              return <Button key={chip.date} type="button" variant="outline" size="sm" disabled={!onSelect} aria-label={`Elegir ${fullLabel}`} aria-pressed={value === chip.date} onClick={() => choose(chip.date)} className={`h-9 shrink-0 rounded-full border-espresso text-xs active:scale-95 ${value === chip.date ? 'bg-espresso text-primary-foreground hover:bg-espresso hover:text-primary-foreground' : 'text-espresso'}`}>{label}</Button>;
            })}
          </div>
        </div>
      </div>
    </div>
  );
}