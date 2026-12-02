import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsFor } from '../_shared/cors.ts';
import { computeProposals, selectChanges, selectTransitional, type ChangeRequest, type Proposal, type SheetRow } from '../_shared/sheetSync.ts';


Deno.serve(async (req) => {
  const corsHeaders = corsFor(req);
        if (req.method === 'OPTIONS') {
                  return new Response(null, { headers: corsHeaders });
        }

             try {
                       const authHeader = req.headers.get('Authorization');
                       if (!authHeader?.startsWith('Bearer ')) {
                                   return new Response(JSON.stringify({ error: 'Unauthorized' }), {
                                                 status: 401,
                                                 headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                                   });
                       }

          const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
                       const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
                       const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

          const userClient = createClient(supabaseUrl, supabaseAnonKey, {
                      global: { headers: { Authorization: authHeader } },
          });
                       const {
                                   data: { user },
                                   error: userError,
                       } = await userClient.auth.getUser();
                       if (userError || !user) {
                                   return new Response(JSON.stringify({ error: 'Unauthorized' }), {
                                                 status: 401,
                                                 headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                                   });
                       }

                       // Verify the user has admin role before allowing bulk price sync
                       const { data: isAdmin, error: adminError } = await userClient.rpc('is_admin');
                       if (adminError || !isAdmin) {
                                   return new Response(JSON.stringify({ error: 'Forbidden' }), {
                                                 status: 403,
                                                 headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                                   });
                       }

          const csvUrl = Deno.env.get('GOOGLE_SHEET_CSV_URL');
                       if (!csvUrl) {
                                   return new Response(
                                                 JSON.stringify({ error: 'GOOGLE_SHEET_CSV_URL not configured' }),
                                         {
                                                         status: 500,
                                                         headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                                         }
                                               );
                       }

          const csvResponse = await fetch(csvUrl);
                       if (!csvResponse.ok) {
                                   return new Response(
                                                 JSON.stringify({ error: 'Failed to fetch CSV' }),
                                         {
                                                         status: 500,
                                                         headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                                         }
                                               );
                       }

          const csvText = await csvResponse.text();
                       const lines = csvText
                         .split('\n')
                         .map((l) => l.trim())
                         .filter((l) => l.length > 0);

          if (lines.length < 2) {
                      return new Response(
                                    JSON.stringify({ updated: 0, skipped: 0, errors: ['CSV has no data rows'] }),
                            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
                                  );
          }

          function parseCsvLine(line: string): string[] {
                      const result: string[] = [];
                      let current = '';
                      let inQuotes = false;
                      for (let i = 0; i < line.length; i++) {
                                    const ch = line[i];
                                    if (ch === '"') {
                                                    if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
                                                                      current += '"';
                                                                      i++;
                                                    } else {
                                                                      inQuotes = !inQuotes;
                                                    }
                                    } else if (ch === ',' && !inQuotes) {
                                                    result.push(current.trim());
                                                    current = '';
                                    } else {
                                                    current += ch;
                                    }
                      }
                      result.push(current.trim());
                      return result;
          }

          // Normalize a string: lowercase, trim, strip accents
          function norm(s: string): string {
                      return (s || '')
                        .normalize('NFD')
                        .replace(/[\u0300-\u036f]/g, '')
                        .toLowerCase()
                        .trim();
          }

          const headers = parseCsvLine(lines[0]).map((h) =>
                      norm(h).replace(/\s+/g, '_')
                                                         );
          const json = (body: unknown, status = 200) =>
                      new Response(JSON.stringify(body), {
                                    status,
                                    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                      });

          // No-mode calls only apply proposals without safety flags.
          let mode: 'preview' | 'apply' | undefined;
          let requested: ChangeRequest[] = [];
          let note: string | null = null;
          try {
                      const raw = await req.text();
                      const body = raw ? JSON.parse(raw) : {};
                      if (body?.mode !== undefined && body.mode !== 'preview' && body.mode !== 'apply') {
                                    return json({ error: 'Invalid mode' }, 400);
                      }
                      mode = body?.mode;
                      if (body?.note !== undefined) {
                                    if (typeof body.note !== 'string' || body.note.length > 200) return json({ error: 'Invalid note' }, 400);
                                    note = body.note;
                      }
                      if (mode === 'apply') {
                                    if (!Array.isArray(body.changes) || body.changes.length > 5000) return json({ error: 'Invalid changes' }, 400);
                                    for (const c of body.changes) {
                                                    if (!c || (c.kind !== 'product' && c.kind !== 'variant') || typeof c.id !== 'string' || typeof c.newPrice !== 'number' || !Number.isFinite(c.newPrice) || (c.newLabel !== null && typeof c.newLabel !== 'string')) {
                                                                      return json({ error: 'Invalid changes' }, 400);
                                                    }
                                    }
                                    requested = body.changes.map((c: ChangeRequest) => ({ kind: c.kind, id: c.id, newPrice: c.newPrice, newLabel: c.newLabel }));
                      }
          } catch {
                      return json({ error: 'Invalid JSON body' }, 400);
          }

          const productIdIdx = headers.indexOf('product_id');
          const nameIdx = headers.indexOf('product_name');
          const categoryIdx = headers.indexOf('category');
          const priceIdx = headers.indexOf('price');
          const variantNameIdx = headers.indexOf('variant_name');
          const variantPriceIdx = headers.indexOf('variant_price');
          if (productIdIdx === -1 || priceIdx === -1) {
                      return json({ updated: 0, skipped: 0, errors: ['CSV missing required columns: product_id, price'] });
          }

          const cell = (cols: string[], idx: number) => (idx >= 0 ? cols[idx] ?? '' : '');
          const rows: SheetRow[] = lines.slice(1).map((line, i) => {
                      const cols = parseCsvLine(line);
                      return {
                                    rowNum: i + 2,
                                    productId: cell(cols, productIdIdx),
                                    productName: cell(cols, nameIdx),
                                    category: cell(cols, categoryIdx),
                                    price: cell(cols, priceIdx),
                                    variantName: cell(cols, variantNameIdx),
                                    variantPrice: cell(cols, variantPriceIdx),
                      };
          });

          const admin = createClient(supabaseUrl, supabaseServiceKey);
          const loadDb = async () => {
                      const [{ data: products, error: pe }, { data: variants, error: ve }, { data: categories, error: ce }] = await Promise.all([
                                    admin.from('products').select('id, name, price, category'),
                                    admin.from('product_variants').select('id, product_id, label, price, sort_order').order('sort_order'),
                                    admin.from('categories').select('value, label'),
                      ]);
                      if (pe || ve || ce || !products || !variants || !categories) throw new Error('Failed to fetch products');
                      return { products, variants, categories };
          };

          const { products, variants, categories } = await loadDb();
          const result = computeProposals(rows, products, variants, categories);

          if (mode === 'preview') {
                      return json({
                                    proposals: result.proposals,
                                    rejected: result.rejected,
                                    notInSheet: result.notInSheet,
                                    unchanged: result.unchanged,
                                    derivedBasePrices: result.derivedBasePrices,
                      });
          }

          const { selected, skipped } = mode === 'apply'
                      ? selectChanges(result.proposals, requested)
                      : selectTransitional(result.proposals);

          const batchId = crypto.randomUUID();
          const applied: Proposal[] = [];
          const errors: string[] = [];
          const logRows: Record<string, unknown>[] = [];
          const touchedProducts = new Set<string>();
          const productNameById = new Map(products.map((p) => [p.id, p.name]));

          for (const p of selected) {
                      const table = p.kind === 'variant' ? 'product_variants' : 'products';
                      const patch = p.kind === 'variant' && p.newLabel !== null
                                    ? { price: p.newPrice, label: p.newLabel }
                                    : { price: p.newPrice };
                      const { error } = await admin.from(table).update(patch).eq('id', p.id);
                      if (error) {
                                    errors.push(`${p.productName}${p.variantLabel ? ` (${p.variantLabel})` : ''}: ${error.message}`);
                                    skipped.push({ id: p.id, reason: 'update_failed' });
                                    continue;
                      }
                      applied.push(p);
                      logRows.push({
                                    batch_id: batchId, kind: p.kind, product_id: p.productId,
                                    variant_id: p.kind === 'variant' ? p.id : null,
                                    product_name: p.productName, variant_label: p.variantLabel,
                                    old_price: p.oldPrice, new_price: p.newPrice, source: 'sheet', actor: user.id,
                                    old_label: p.variantLabel, new_label: p.newLabel ?? p.variantLabel, note,
                      });
                      if (p.kind === 'variant') touchedProducts.add(p.productId);
          }

          // Recompute base price = min of ALL current variant prices
          for (const pid of touchedProducts) {
                      const [{ data: fresh }, { data: prod }] = await Promise.all([
                                    admin.from('product_variants').select('price').eq('product_id', pid),
                                    admin.from('products').select('price').eq('id', pid).single(),
                      ]);
                      if (!fresh || fresh.length === 0 || !prod) continue;
                      const minCents = Math.min(...fresh.map((v) => Math.round(Number(v.price) * 100)));
                      const oldCents = Math.round(Number(prod.price) * 100);
                      if (minCents === oldCents) continue;
                      const { error } = await admin.from('products').update({ price: minCents / 100 }).eq('id', pid);
                      if (error) { errors.push(`${productNameById.get(pid)}: ${error.message}`); continue; }
                      logRows.push({
                                    batch_id: batchId, kind: 'product', product_id: pid, variant_id: null,
                                    product_name: productNameById.get(pid) ?? null, variant_label: null,
                                    old_price: oldCents / 100, new_price: minCents / 100, source: 'sheet', actor: user.id,
                                    old_label: null, new_label: null, note,
                      });
          }

          if (logRows.length > 0) {
                      const { error } = await admin.from('price_change_log').insert(logRows);
                      if (error) errors.push(`price_change_log: ${error.message}`);
          }

          if (result.sheetProductIds.length > 0) {
                      await admin.from('products').update({ last_price_sync: new Date().toISOString() }).in('id', result.sheetProductIds);
          }

          const cutoff = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
          await admin.from('price_change_log').delete().lt('created_at', cutoff);

          const response: Record<string, unknown> = { batchId, applied, skipped };
          if (mode === undefined) {
                      // Transitional fields kept for the current admin button
                      response.updated = applied.length;
                      response.rejected = result.rejected;
                      response.errors = errors;
          } else if (errors.length) {
                      response.errors = errors;
          }
          return json(response);
             } catch (error) {
                       console.error('Sync error:', error);
                       return new Response(JSON.stringify({ error: 'Internal error' }), {
                                   status: 500,
                                   headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                       });
             }
});
