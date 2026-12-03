import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import NextPickupDates, { collectPickupDates, loadPickupDates } from './NextPickupDates';

const mocks = vi.hoisted(() => ({ blocked: vi.fn(), full: vi.fn() }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: {
  from: () => ({ select: () => ({ gte: () => ({ abortSignal: mocks.blocked }) }) }),
  rpc: (_name: string, args: { _date: string }) => ({ abortSignal: () => mocks.full(args._date) }),
} }));

describe('next pickup dates', () => {
  it('starts at the existing minimum and returns exactly 7 enabled calendar dates', async () => {
    const full = vi.fn(async () => false);
    const dates = await collectPickupDates('2026-12-04', {}, full);
    expect(dates.map(chip => chip.date)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10']);
    expect(full).not.toHaveBeenCalledWith('2026-12-03');
  });
  it('excludes blocked days from selection and preserves their reason inside the range', async () => {
    const full = vi.fn(async () => false);
    const dates = await collectPickupDates('2026-12-04', { '2026-12-05': 'Cerrado por evento', '2026-12-12': 'Fuera del rango' }, full);
    expect(dates.filter(chip => chip.enabled)).toHaveLength(7);
    expect(dates.find(chip => chip.date === '2026-12-05')).toEqual({ date: '2026-12-05', enabled: false, reason: 'Cerrado por evento' });
    expect(dates.at(-1)?.date).toBe('2026-12-11');
    expect(dates.some(chip => chip.date === '2026-12-12')).toBe(false);
    expect(full).not.toHaveBeenCalledWith('2026-12-05');
  });
  it('omits full dates using the existing public check and continues to seven', async () => {
    const dates = await collectPickupDates('2026-12-04', {}, async date => date === '2026-12-06');
    expect(dates.some(chip => chip.date === '2026-12-06')).toBe(false);
    expect(dates.filter(chip => chip.enabled)).toHaveLength(7);
    expect(dates.at(-1)?.date).toBe('2026-12-11');
  });
  it('handles calendar boundaries without imposing weekend exclusions', async () => {
    const dates = await collectPickupDates('2026-12-30', {}, async () => false);
    expect(dates.map(chip => chip.date)).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05']);
  });
  it('stops cancelled checks rather than scanning indefinitely', async () => {
    const controller = new AbortController(); controller.abort();
    const full = vi.fn(async () => false);
    await expect(collectPickupDates('2026-12-04', {}, full, controller.signal)).rejects.toThrow();
    expect(full).not.toHaveBeenCalled();
  });
  it('fails safely when blocked-date loading fails', async () => {
    mocks.blocked.mockResolvedValueOnce({ data: null, error: new Error('offline') });
    await expect(loadPickupDates('2026-12-04', new AbortController().signal)).rejects.toThrow('offline');
  });
  it('does not treat unknown capacity as enabled', async () => {
    mocks.blocked.mockResolvedValueOnce({ data: [], error: null });
    mocks.full.mockResolvedValue({ data: null, error: new Error('offline') });
    await expect(loadPickupDates('2026-12-04', new AbortController().signal)).rejects.toThrow('offline');
  });
  it('writes the selected date through the callback, without submitting the form', async () => {
    const onSelect = vi.fn(); const onSubmit = vi.fn(event => event.preventDefault());
    const loadDates = vi.fn(async () => [{ date: '2026-12-04', enabled: true }]);
    render(<form onSubmit={onSubmit}><NextPickupDates minDate="2026-12-04" value="" onSelect={onSelect} loadDates={loadDates}><input aria-label="Fecha" type="date" /></NextPickupDates></form>);
    const button = await screen.findByRole('button', { name: /Elegir/ });
    fireEvent.click(button);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('2026-12-04');
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it('keeps the original picker usable when loading fails', async () => {
    render(<NextPickupDates minDate="2026-12-04" value="" loadDates={async () => { throw new Error('offline'); }}><input aria-label="Fecha manual" type="date" /></NextPickupDates>);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Elegir/ })).toBeNull());
    const input = screen.getByLabelText('Fecha manual');
    fireEvent.change(input, { target: { value: '2026-12-08' } });
    expect(input).toHaveValue('2026-12-08');
  });
});