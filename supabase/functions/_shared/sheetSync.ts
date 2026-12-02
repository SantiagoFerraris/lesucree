// Pure price-sync logic shared by sync-prices-from-sheet. No I/O here.

export interface SheetRow {
  rowNum: number;
  productId: string;
  productName: string;
  price: string;
  variantName: string;
  variantPrice: string;
}
export interface DbProduct { id: string; name: string; price: number }
export interface DbVariant { id: string; product_id: string; label: string; price: number }

export type Kind = 'product' | 'variant';
export interface Proposal {
  kind: Kind;
  id: string;
  productId: string;
  productName: string;
  variantLabel: string | null;
  oldPrice: number;
  newPrice: number;
  changePct: number | null;
  flags: string[];
}
export interface Rejected {
  rowNum: number;
  productName: string;
  variantName: string;
  reason: string;
  availableLabels?: string[];
}
export interface NotInSheet { productId: string; productName: string; variantId: string; label: string; reason: 'not_in_sheet' }
export interface DerivedBase { productId: string; productName: string; oldPrice: number; newPrice: number }

export interface ProposalResult {
  proposals: Proposal[];
  rejected: Rejected[];
  notInSheet: NotInSheet[];
  unchanged: number;
  derivedBasePrices: DerivedBase[];
  sheetProductIds: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PRICE_RE = /^\d+(\.\d{1,2})?$/;

/** trim, collapse whitespace, lowercase, strip accents — nothing else. */
export function normLabel(s: string): string {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Returns price in cents, or null when invalid (format or zero). */
export function parsePriceCents(raw: string): number | null {
  const s = (raw ?? '').trim();
  if (!PRICE_RE.test(s)) return null;
  const [int, dec = ''] = s.split('.');
  const cents = Number(int) * 100 + Number((dec + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  return cents;
}

const toCents = (n: number) => Math.round(Number(n) * 100);

function makeProposal(
  kind: Kind, id: string, product: DbProduct, variantLabel: string | null,
  oldCents: number, newCents: number, sheetProductName: string,
): Proposal {
  const changePct = oldCents > 0 ? Math.round(((newCents - oldCents) / oldCents) * 1000) / 10 : null;
  const flags: string[] = [];
  if (changePct === null || Math.abs(changePct) >= 30) flags.push('big_change');
  if (normLabel(sheetProductName) !== normLabel(product.name)) flags.push('name_mismatch');
  return {
    kind, id, productId: product.id, productName: product.name, variantLabel,
    oldPrice: oldCents / 100, newPrice: newCents / 100, changePct, flags,
  };
}

export function computeProposals(rows: SheetRow[], products: DbProduct[], variants: DbVariant[]): ProposalResult {
  const productById = new Map(products.map((p) => [p.id.toLowerCase(), p]));
  const variantsByProduct = new Map<string, DbVariant[]>();
  for (const v of variants) {
    const k = v.product_id.toLowerCase();
    if (!variantsByProduct.has(k)) variantsByProduct.set(k, []);
    variantsByProduct.get(k)!.push(v);
  }

  const rejected: Rejected[] = [];
  const reject = (r: SheetRow, reason: string, availableLabels?: string[]) =>
    rejected.push({ rowNum: r.rowNum, productName: r.productName, variantName: r.variantName, reason, ...(availableLabels ? { availableLabels } : {}) });

  // 1) Product resolution + grouping by (product, normalized variant)
  const groups = new Map<string, { product: DbProduct; rows: SheetRow[] }>();
  const sheetProductIds = new Set<string>();
  for (const r of rows) {
    const pid = (r.productId || '').trim().toLowerCase();
    if (!pid) { reject(r, 'missing_product_id'); continue; }
    if (!UUID_RE.test(pid)) { reject(r, 'invalid_product_id'); continue; }
    const product = productById.get(pid);
    if (!product) { reject(r, 'unknown_product_id'); continue; }
    sheetProductIds.add(product.id);
    const key = `${pid}::${normLabel(r.variantName)}`;
    if (!groups.has(key)) groups.set(key, { product, rows: [] });
    groups.get(key)!.rows.push(r);
  }

  const proposals: Proposal[] = [];
  let unchanged = 0;
  const matchedVariantIds = new Set<string>();
  const newVariantCents = new Map<string, number>(); // variant id -> proposed cents

  for (const { product, rows: grp } of groups.values()) {
    if (grp.length > 1) { grp.forEach((r) => reject(r, 'duplicate_row')); continue; }
    const r = grp[0];
    const dbVars = variantsByProduct.get(product.id.toLowerCase()) ?? [];
    const vName = normLabel(r.variantName);

    if (dbVars.length === 0) {
      if (vName) { reject(r, 'variant_not_found', []); continue; }
      const cents = parsePriceCents(r.price);
      if (cents === null) { reject(r, 'invalid_price'); continue; }
      const old = toCents(product.price);
      if (old === cents) { unchanged++; continue; }
      proposals.push(makeProposal('product', product.id, product, null, old, cents, r.productName));
      continue;
    }

    if (!vName) { reject(r, 'missing_variant_name'); continue; }
    const matches = dbVars.filter((v) => normLabel(v.label) === vName);
    if (matches.length > 1) { reject(r, 'ambiguous_variant'); continue; }
    if (matches.length === 0) { reject(r, 'variant_not_found', dbVars.map((v) => v.label)); continue; }
    const v = matches[0];
    matchedVariantIds.add(v.id);
    const cents = parsePriceCents(r.variantPrice);
    if (cents === null) { reject(r, 'invalid_price'); continue; }
    const old = toCents(v.price);
    if (old === cents) { unchanged++; continue; }
    newVariantCents.set(v.id, cents);
    proposals.push(makeProposal('variant', v.id, product, v.label, old, cents, r.productName));
  }

  // 2) not_in_sheet + derived base prices for products with variants present in the sheet
  const notInSheet: NotInSheet[] = [];
  const derivedBasePrices: DerivedBase[] = [];
  for (const pid of sheetProductIds) {
    const product = productById.get(pid.toLowerCase())!;
    const dbVars = variantsByProduct.get(pid.toLowerCase()) ?? [];
    if (dbVars.length === 0) continue;
    for (const v of dbVars) {
      if (!matchedVariantIds.has(v.id)) {
        notInSheet.push({ productId: product.id, productName: product.name, variantId: v.id, label: v.label, reason: 'not_in_sheet' });
      }
    }
    const min = Math.min(...dbVars.map((v) => newVariantCents.get(v.id) ?? toCents(v.price)));
    const old = toCents(product.price);
    if (min !== old) derivedBasePrices.push({ productId: product.id, productName: product.name, oldPrice: old / 100, newPrice: min / 100 });
  }

  rejected.sort((a, b) => a.rowNum - b.rowNum);
  return { proposals, rejected, notInSheet, unchanged, derivedBasePrices, sheetProductIds: [...sheetProductIds] };
}

export interface ChangeRequest { kind: Kind; id: string; newPrice: number }

/** Keeps only client items matching a current server proposal exactly. */
export function selectChanges(proposals: Proposal[], requested: ChangeRequest[]) {
  const byKey = new Map(proposals.map((p) => [`${p.kind}:${p.id}`, p]));
  const selected: Proposal[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const c of requested) {
    const key = `${c.kind}:${c.id}`;
    const p = byKey.get(key);
    if (!p || seen.has(key) || toCents(c.newPrice) !== toCents(p.newPrice) || Number(c.newPrice) !== p.newPrice) {
      skipped.push({ id: String(c.id), reason: 'sheet_changed' });
      continue;
    }
    seen.add(key);
    selected.push(p);
  }
  return { selected, skipped };
}
