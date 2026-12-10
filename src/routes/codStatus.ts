import type { Context } from 'hono';
import type { Env } from '../types';
import { ValidationInputError } from '../errors';
import { AmazonLogisticsProvider } from '../providers/AmazonLogisticsProvider';
import { getBusinessDayRange, getPrepareDepositRange, getRemittancePortalFetchRange, todayIstYmd } from '../utils/dateRange';
import { requireAmazonSessionOrThrow, respondCached } from './executiveAmazon';
import { prepareDepositStatus, remittanceStatus } from '../services/codStatus';
import { reconciliationWithSccCash } from '../services/codCashCoverage';
import { loadWorkforceRosterMap } from '../services/workforceRoster';
import { normalizeTransporterId } from '../config';
import { cleanDriverDisplayName } from '../utils/expectedCash';

/** Admin-only bridge. OpsPulse resolves the station from its authorized location/master;
 * unlike the legacy cron roster, the interactive view must allow master-added AMXL stations. */
export async function codStatusHandler(c: Context<{ Bindings: Env }>) {
  const body = await c.req.json<{ stationCode?: string; fresh?: boolean }>();
  const stationCode = String(body.stationCode ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,12}$/.test(stationCode)) throw new ValidationInputError('Valid station code required');
  const date = todayIstYmd();
  return respondCached(c, `cod-status:v6:${stationCode}:${date}`, body.fresh === true, async () => {
    const session = await requireAmazonSessionOrThrow(c.env, `cod-status:${stationCode}`, stationCode);
    const provider = new AmazonLogisticsProvider(c.env.AMAZON_PROXY_BASE_URL, true);
    // Match the portal's current calendar date; the pending-reconciliation value itself is cumulative.
    const range = getBusinessDayRange(date);
    async function component<T>(name: string, read: () => Promise<T>) {
      try { const data = await read(); return { state: 'ok', checkedAt: new Date().toISOString(), data }; }
      catch (error) {
        console.error('cod-status component unavailable', { stationCode, component: name, message: error instanceof Error ? error.message : 'Unknown error' });
        return { state: 'unavailable', checkedAt: new Date().toISOString(), data: null };
      }
    }
    const [reconciliation, prepareDeposit, remittances] = await Promise.all([
      component('reconciliation', async () => {
        const [drivers, cash, roster] = await Promise.all([
          provider.getActiveDrivers(stationCode, session.auth),
          provider.getOutstandingAssociateCash(stationCode, session.auth),
          loadWorkforceRosterMap(c.env).catch(() => ({ byTransporterId: new Map(), source: 'none' as const, syncedAt: null, count: 0 })),
        ]);
        const rawEntries = await provider.getDriverReconciliation(stationCode, range, drivers, session.auth);
        const names = new Map<string, string>();
        for (const driver of drivers) {
          const key = normalizeTransporterId(driver.tasId);
          const clean = driver.store ? String(driver.driverName ?? '').trim() : cleanDriverDisplayName(driver.driverName);
          if (key && clean) names.set(key, clean);
        }
        for (const [id, person] of roster.byTransporterId) {
          const clean = String(person.fullName ?? '').trim();
          if (id && clean) names.set(normalizeTransporterId(id), clean);
        }
        const entries = rawEntries.map((entry) => {
          if (entry.store) return entry;
          const id = normalizeTransporterId(entry.driverInfo?.id);
          const preferred = (id ? names.get(id) : null) || cleanDriverDisplayName(entry.driverInfo?.name);
          return preferred
            ? { ...entry, driverInfo: { ...entry.driverInfo, name: preferred } }
            : entry;
        });
        return reconciliationWithSccCash(entries, cash, names);
      }),
      component('prepareDeposit', async () => ({...prepareDepositStatus(await provider.getStationLiabilitySummary(stationCode, getPrepareDepositRange(date), session.auth)), sourceScope: 'outstanding_history', sourceWindow: getPrepareDepositRange(date)})),
      component('remittances', async () => {
        const entries = await provider.getRemittances(stationCode, range, session.auth, { sources: 'primary' });
        return remittanceStatus(entries, true, date);
      }),
    ]);
    return { status: 'ok', version: 1, stationCode, date, fetchedAt: new Date().toISOString(),
      remittanceWindow: getRemittancePortalFetchRange(date, date), reconciliation, prepareDeposit, remittances };
  });
}
