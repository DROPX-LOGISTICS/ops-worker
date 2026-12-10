import type {
  Driver,
  ExpectedCashByDriver,
  ExpectedCashShipment,
  ExpectedCashSummary,
  AgeingPackageDetail,
  WorkforceAssociate,
} from '../types';
import { normalizeTransporterId } from '../config';
import { round2 } from './number';

function isCashMethod(method: string | null | undefined): boolean {
  return (method ?? '').trim().toUpperCase() === 'CASH';
}

/** Ageing money fields are often in paise (e.g. 284723.0 → 2847.23). */
function toRupees(amount: number): number {
  return round2(amount / 100);
}

function dateOnly(lastUpdatedTime: string | null): string | null {
  if (!lastUpdatedTime) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(lastUpdatedTime.trim());
  if (m) return m[1]!;
  const part = lastUpdatedTime.trim().split(/\s+/)[0];
  return part || null;
}

/**
 * Amazon access point IDs look like "Store_Reliance Pets_SO" — strip the leading
 * "Store_" marker and the trailing "_XX" short code to get a clean, matchable name.
 * Falls back to the raw id (trimmed) if it doesn't follow that pattern.
 */
function parseAccessPointStoreName(accessPointId: string): string {
  const trimmed = accessPointId.trim();
  if (!trimmed) return '';
  const withoutPrefix = trimmed.replace(/^Store[_\s]+/i, '');
  const withoutSuffix = withoutPrefix.replace(/[_\s]+[A-Za-z]{1,4}$/, '');
  return (withoutSuffix.trim() || withoutPrefix.trim() || trimmed).trim();
}

/** Strip trailing "/ DROP / 205406921" or "/SPVAN_DROP/..." suffixes from Amazon getDrivers names. */
export function cleanDriverDisplayName(raw: string | null | undefined): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/^store[\s/_-]/i.test(text)) return parseAccessPointStoreName(text);
  return text.split('/')[0]?.trim() || text;
}

/**
 * Prefer Cortex workforce fullName, then Amazon recon name, then cleaned getDrivers name.
 * Stores/access points keep their store name untouched.
 */
export function resolvePreferredDriverName(params: {
  tasId?: string | null;
  driver?: Driver | null;
  workforceByTransporterId?: Map<string, WorkforceAssociate>;
  reconNamesByTasId?: Map<string, string>;
}): string {
  if (params.driver?.store) {
    return String(params.driver.driverName ?? '').trim();
  }
  const tasKey = normalizeTransporterId(params.tasId ?? params.driver?.tasId);
  if (tasKey) {
    const wfName = params.workforceByTransporterId?.get(tasKey)?.fullName?.trim();
    if (wfName) return wfName;
    const reconName = params.reconNamesByTasId?.get(tasKey)?.trim();
    if (reconName && reconName.toUpperCase() !== 'UNKNOWN') return cleanDriverDisplayName(reconName);
  }
  return cleanDriverDisplayName(params.driver?.driverName);
}

/** Apply Cortex workforce / clean display names to active drivers without changing employeeId or tasId. */
export function applyPreferredDriverNames(
  drivers: Driver[],
  workforceByTransporterId?: Map<string, WorkforceAssociate>,
  reconNamesByTasId?: Map<string, string>,
): Driver[] {
  return drivers.map((driver) => {
    if (driver.store) return driver;
    const preferred = resolvePreferredDriverName({
      tasId: driver.tasId,
      driver,
      workforceByTransporterId,
      reconNamesByTasId,
    });
    return preferred ? { ...driver, driverName: preferred } : driver;
  });
}

function toShipment(pkg: AgeingPackageDetail, employeeId: number | null): ExpectedCashShipment {
  return {
    barcode: pkg.trackingId,
    shipmentNo: pkg.orderingOrderId,
    employeeId,
    paymentMethod: (pkg.actualPaymentMethod ?? pkg.paymentMethod).toUpperCase(),
    shipmentStatus: pkg.state,
    shipmentType: pkg.packageType,
    updateDate: dateOnly(pkg.lastUpdatedTime),
    receivableAmount: { value: toRupees(pkg.orderAmount ?? 0) },
    receivedAmount: { value: toRupees(pkg.receivableAmount) },
  };
}

type Bucket = {
  employeeId: number | null;
  driverName: string;
  tasId: string | null;
  mappedToActiveDriver: boolean;
  mappedFromWorkforce: boolean;
  isAccessPoint: boolean;
  shipments: ExpectedCashShipment[];
};

function lookupWorkforce(
  map: Map<string, WorkforceAssociate> | undefined,
  transporterId: string,
): WorkforceAssociate | undefined {
  if (!map) return undefined;
  const key = normalizeTransporterId(transporterId);
  return key ? map.get(key) : undefined;
}

/**
 * Ageing CASH packages → expectedCash for the frontend.
 * Filters on actualPaymentMethod === CASH.
 * Matches driverId → drivers[].tasId when possible; unmatched driverIds
 * fall back to workforce roster (transporter_id) when provided.
 */
export function buildExpectedCashFromAgeing(
  drivers: Driver[],
  packages: AgeingPackageDetail[],
  workforceByTransporterId?: Map<string, WorkforceAssociate>,
  reconNamesByTasId?: Map<string, string>,
): ExpectedCashSummary {
  const cashPackages = packages.filter((p) => isCashMethod(p.actualPaymentMethod));
  const byTasId = new Map<string, Driver>();
  for (const d of drivers) {
    const tas = normalizeTransporterId(d.tasId);
    if (tas) byTasId.set(tas, d);
  }

  const buckets = new Map<string, Bucket>();

  for (const pkg of cashPackages) {
    // Access-point / locker deliveries carry a useless-or-empty driverId — Amazon tags
    // them with accessPointId instead, so that has to take priority as the identity.
    const accessPointId = normalizeTransporterId(pkg.accessPointId);
    const storeName = accessPointId ? parseAccessPointStoreName(pkg.accessPointId ?? '') : '';
    const driverId = normalizeTransporterId(pkg.driverId);
    const bucketKey = accessPointId ? `ap:${accessPointId}` : driverId || '__unassigned__';
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      const driver = !accessPointId && driverId ? byTasId.get(driverId) : undefined;
      if (accessPointId) {
        bucket = {
          employeeId: null,
          driverName: storeName || `Access point (${accessPointId})`,
          // Raw accessPointId as tasId — a stable, unique identity per store so it never
          // collapses into the shared "unassigned" bucket with other stores/drivers.
          tasId: pkg.accessPointId ? pkg.accessPointId.trim() : accessPointId,
          mappedToActiveDriver: false,
          mappedFromWorkforce: false,
          isAccessPoint: true,
          shipments: [],
        };
      } else if (driver) {
        const preferredName = resolvePreferredDriverName({
          tasId: driver.tasId || driverId,
          driver,
          workforceByTransporterId,
          reconNamesByTasId,
        });
        bucket = {
          employeeId: driver.employeeId,
          driverName: preferredName || driver.driverName,
          tasId: driver.tasId,
          mappedToActiveDriver: true,
          mappedFromWorkforce: Boolean(lookupWorkforce(workforceByTransporterId, driver.tasId || driverId)),
          isAccessPoint: false,
          shipments: [],
        };
      } else if (driverId) {
        const wf = lookupWorkforce(workforceByTransporterId, driverId);
        const reconName = reconNamesByTasId?.get(driverId)?.trim();
        const fallbackName = wf?.fullName?.trim()
          || (reconName && reconName.toUpperCase() !== 'UNKNOWN' ? cleanDriverDisplayName(reconName) : '')
          || `Unmapped driver (${driverId})`;
        bucket = {
          employeeId: null,
          driverName: fallbackName,
          tasId: driverId,
          mappedToActiveDriver: false,
          mappedFromWorkforce: Boolean(wf),
          isAccessPoint: false,
          shipments: [],
        };
      } else {
        bucket = {
          employeeId: null,
          driverName: 'Unassigned driver',
          tasId: null,
          mappedToActiveDriver: false,
          mappedFromWorkforce: false,
          isAccessPoint: false,
          shipments: [],
        };
      }
      buckets.set(bucketKey, bucket);
    }
    bucket.shipments.push(toShipment(pkg, bucket.employeeId));
  }

  const byDriver: ExpectedCashByDriver[] = [];
  let totalReceived = 0;
  let shipmentCount = 0;

  for (const bucket of buckets.values()) {
    let driverTotal = 0;
    for (const s of bucket.shipments) driverTotal += s.receivedAmount.value;
    driverTotal = round2(driverTotal);
    totalReceived += driverTotal;
    shipmentCount += bucket.shipments.length;
    byDriver.push({
      employeeId: bucket.employeeId,
      driverName: bucket.driverName,
      tasId: bucket.tasId,
      mappedToActiveDriver: bucket.mappedToActiveDriver,
      mappedFromWorkforce: bucket.mappedFromWorkforce || undefined,
      isAccessPoint: bucket.isAccessPoint || undefined,
      totalReceived: driverTotal,
      shipmentCount: bucket.shipments.length,
      shipments: bucket.shipments,
    });
  }

  byDriver.sort((a, b) => b.totalReceived - a.totalReceived);

  return {
    totalReceived: round2(totalReceived),
    shipmentCount,
    byDriver,
  };
}
