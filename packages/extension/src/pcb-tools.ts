import { getActiveDocumentInfo } from './selection';

export interface AlignCheckParams {
  designators: string[];
  axis: 'x' | 'y';
  axisValue?: number;
  minGapMil?: number;
  pairs?: Array<[string, string]>;
  mode?: 'mirror' | 'distribute';
  apply?: boolean;
  authorized?: boolean;
}

export interface RoutePoint {
  x: number;
  y: number;
}

export interface RouteBatchItem {
  net: string;
  layer: number | string;
  lineWidth: number;
  points: RoutePoint[];
}

export interface RouteBatchParams {
  routes: RouteBatchItem[];
  verifyUnconnected?: boolean;
  apply?: boolean;
  authorized?: boolean;
}

export type LabelSide = 'top' | 'bottom' | 'left' | 'right';

export interface LabelFitParams {
  designators?: string[];
  clearanceMil?: number;
  preferredSides?: LabelSide[];
  stepMil?: number;
  maxAttempts?: number;
  apply?: boolean;
  authorized?: boolean;
}

export interface CapabilitiesParams {
  includeMethods?: boolean;
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const DEFAULT_COMP_HALF_W = 20;
const DEFAULT_COMP_HALF_H = 20;
const DEFAULT_PAD_HALF = 12;

function safeCall<T>(target: unknown, methodName: string): T | undefined {
  if (!target || typeof target !== 'object') return undefined;
  const fn = (target as Record<string, unknown>)[methodName];
  if (typeof fn !== 'function') return undefined;
  try {
    return (fn as () => T).call(target);
  } catch {
    return undefined;
  }
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

async function readArray(read: () => Promise<any[] | null> | any[] | null | undefined): Promise<any[]> {
  try {
    const res = await read();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

function requireAuthorization(toolName: string, apply: boolean, authorized: boolean): string | null {
  if (!apply) return null;
  if (authorized === true) return null;
  return `${toolName}: apply=true requires explicit authorization (authorized=true). Preview mode (apply=false) performs no writes.`;
}

function bboxOverlap(a: BBox, b: BBox): { overlapX: number; overlapY: number; gapMil: number } {
  const overlapX = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const overlapY = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
  if (overlapX > 0 && overlapY > 0) {
    return { overlapX: round2(overlapX), overlapY: round2(overlapY), gapMil: round2(-Math.min(overlapX, overlapY)) };
  }
  const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  return { overlapX: 0, overlapY: 0, gapMil: round2(Math.hypot(dx, dy)) };
}

function shiftBBox(box: BBox, dx: number, dy: number): BBox {
  return {
    minX: box.minX + dx,
    minY: box.minY + dy,
    maxX: box.maxX + dx,
    maxY: box.maxY + dy,
  };
}

function extractPadBBox(pad: any, extraClearance = 0): BBox | null {
  const x = safeCall<number>(pad, 'getState_X');
  const y = safeCall<number>(pad, 'getState_Y');
  if (!isFiniteNum(x) || !isFiniteNum(y)) return null;

  let halfW = DEFAULT_PAD_HALF;
  let halfH = DEFAULT_PAD_HALF;

  const padInfo = safeCall<any>(pad, 'getState_Pad');
  if (Array.isArray(padInfo)) {
    // Common EasyEDA pad geometry array shapes: ['ELLIPSE', w, h] or ['RECT', w, h, ...]
    const w = padInfo[1];
    const h = padInfo[2];
    if (isFiniteNum(w) && w > 0) halfW = w / 2;
    if (isFiniteNum(h) && h > 0) halfH = h / 2;
  } else {
    const w = safeCall<number>(pad, 'getState_Width');
    const h = safeCall<number>(pad, 'getState_Height');
    const hole = safeCall<number>(pad, 'getState_HoleDiameter');
    if (isFiniteNum(w) && w > 0) halfW = w / 2;
    else if (isFiniteNum(hole) && hole > 0) halfW = hole / 2 + 4;
    if (isFiniteNum(h) && h > 0) halfH = h / 2;
    else if (isFiniteNum(hole) && hole > 0) halfH = hole / 2 + 4;
  }

  return {
    minX: x - halfW - extraClearance,
    minY: y - halfH - extraClearance,
    maxX: x + halfW + extraClearance,
    maxY: y + halfH + extraClearance,
  };
}

function getPadParentId(pad: any): string {
  const pid =
    safeCall<string>(pad, 'getState_ParentPrimitiveId') ??
    safeCall<string>(pad, 'getState_ComponentPrimitiveId') ??
    safeCall<string>(pad, 'getState_ComponentId') ??
    '';
  return String(pid ?? '').trim();
}

function buildComponentBBox(
  compPrim: any,
  cx: number,
  cy: number,
  padsByCompId: Map<string, BBox[]>
): { box: BBox; source: 'pads' | 'fallback' } {
  const cid = String(safeCall(compPrim, 'getState_PrimitiveId') ?? '');
  const padBoxes = cid ? padsByCompId.get(cid) : undefined;
  if (padBoxes && padBoxes.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const b of padBoxes) {
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
    return { box: { minX, minY, maxX, maxY }, source: 'pads' };
  }
  return {
    box: {
      minX: cx - DEFAULT_COMP_HALF_W,
      minY: cy - DEFAULT_COMP_HALF_H,
      maxX: cx + DEFAULT_COMP_HALF_W,
      maxY: cy + DEFAULT_COMP_HALF_H,
    },
    source: 'fallback',
  };
}

function indexPadsByComponent(rawPads: any[]): {
  byCompId: Map<string, BBox[]>;
  allPadBoxes: BBox[];
} {
  const byCompId = new Map<string, BBox[]>();
  const allPadBoxes: BBox[] = [];
  for (const pad of rawPads) {
    const b = extractPadBBox(pad, 0);
    if (!b) continue;
    allPadBoxes.push(b);
    const parentId = getPadParentId(pad);
    if (parentId) {
      if (!byCompId.has(parentId)) byCompId.set(parentId, []);
      byCompId.get(parentId)!.push(b);
    }
  }
  return { byCompId, allPadBoxes };
}

/**
 * High-level tool: pcb.alignCheck (`eda_pcb_align_check`)
 * Batch symmetric placement by designators, symmetry axis, and minimum spacing.
 * Preview performs zero writes; apply=true requires authorized=true.
 */
export async function executePcbAlignCheck(eda: any, params: AlignCheckParams) {
  const apply = Boolean(params?.apply);
  const authorized = Boolean(params?.authorized);
  const authErr = requireAuthorization('pcb.alignCheck', apply, authorized);
  if (authErr) {
    return { ok: false as const, error: authErr };
  }

  const axis = params?.axis;
  if (axis !== 'x' && axis !== 'y') {
    return { ok: false as const, error: 'Parameter `axis` must be "x" or "y".' };
  }

  const rawDesignators = Array.isArray(params?.designators)
    ? params.designators.map((d) => String(d).trim()).filter(Boolean)
    : [];
  const designators = [...new Set(rawDesignators)];
  if (designators.length < 2) {
    return { ok: false as const, error: 'Parameter `designators` must contain at least 2 component designators.' };
  }

  const minGapMil = isFiniteNum(params?.minGapMil) && params.minGapMil >= 0 ? params.minGapMil : 0;
  const mode = params?.mode === 'distribute' ? 'distribute' : 'mirror';

  const [doc, rawComps, rawPads] = await Promise.all([
    getActiveDocumentInfo(eda),
    readArray(() => eda?.pcb_PrimitiveComponent?.getAll?.()),
    readArray(() => eda?.pcb_PrimitivePad?.getAll?.()),
  ]);

  const warnings: string[] = [];
  if (doc.documentType !== 'pcb' && doc.documentType !== 'footprint') {
    warnings.push(`Active document type is "${doc.documentType}", expected "pcb".`);
  }

  const { byCompId: padsByCompId } = indexPadsByComponent(rawPads);

  interface CompEntry {
    prim: any;
    primitiveId: string;
    designator: string;
    x: number;
    y: number;
    rotation: number;
    box: BBox;
    bboxSource: 'pads' | 'fallback';
  }

  const allEntries: CompEntry[] = [];
  const byDesignator = new Map<string, CompEntry>();
  for (const prim of rawComps) {
    const primitiveId = String(safeCall(prim, 'getState_PrimitiveId') ?? '').trim();
    const designator = String(safeCall(prim, 'getState_Designator') ?? '').trim();
    const x = safeCall<number>(prim, 'getState_X');
    const y = safeCall<number>(prim, 'getState_Y');
    if (!designator || !isFiniteNum(x) || !isFiniteNum(y)) continue;
    const rotation = safeCall<number>(prim, 'getState_Rotation') ?? 0;
    const { box, source } = buildComponentBBox(prim, x, y, padsByCompId);
    const entry: CompEntry = { prim, primitiveId, designator, x, y, rotation, box, bboxSource: source };
    allEntries.push(entry);
    if (!byDesignator.has(designator)) byDesignator.set(designator, entry);
  }

  const missingDesignators = designators.filter((d) => !byDesignator.has(d));
  const targets = designators
    .map((d) => byDesignator.get(d))
    .filter((e): e is CompEntry => Boolean(e));

  if (targets.length < 2) {
    return {
      ok: false as const,
      error: `Found fewer than 2 target components on canvas (missing: ${missingDesignators.join(', ')}).`,
    };
  }

  const fallbackCount = targets.filter((t) => t.bboxSource === 'fallback').length;
  if (fallbackCount > 0) {
    warnings.push(
      `${fallbackCount} target component(s) lack linked pad geometry; using fallback bounding box (±${DEFAULT_COMP_HALF_W}×±${DEFAULT_COMP_HALF_H} mil).`
    );
  }

  const axisValue = isFiniteNum(params?.axisValue)
    ? params.axisValue
    : round2(
        targets.reduce((sum, t) => sum + (axis === 'x' ? t.x : t.y), 0) / targets.length
      );

  // Build symmetric pairs
  const pairs: Array<[CompEntry, CompEntry]> = [];
  const used = new Set<string>();
  if (Array.isArray(params?.pairs) && params.pairs.length > 0) {
    for (const pair of params.pairs) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const a = byDesignator.get(String(pair[0]).trim());
      const b = byDesignator.get(String(pair[1]).trim());
      if (a && b && a.designator !== b.designator && !used.has(a.designator) && !used.has(b.designator)) {
        pairs.push([a, b]);
        used.add(a.designator);
        used.add(b.designator);
      }
    }
  } else {
    const sorted = [...targets].sort((a, b) =>
      axis === 'x' ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x
    );
    let left = 0;
    let right = sorted.length - 1;
    while (left < right) {
      pairs.push([sorted[left], sorted[right]]);
      used.add(sorted[left].designator);
      used.add(sorted[right].designator);
      left++;
      right--;
    }
  }

  // Compute proposed target coordinates
  const proposed = new Map<string, { x: number; y: number; rotation: number }>();
  for (const t of targets) {
    proposed.set(t.designator, { x: t.x, y: t.y, rotation: t.rotation });
  }

  const pairChecks: Array<{
    a: string;
    b: string;
    centerDistanceMil: number;
    gapMil: number;
    symmetricErrorMil: number;
    status: 'ok' | 'gap_violation' | 'collision';
  }> = [];

  for (const [a, b] of pairs) {
    let ax = a.x;
    let ay = a.y;
    let bx = b.x;
    let by = b.y;

    if (axis === 'x') {
      const avgDist = Math.abs(a.x - axisValue) / 2 + Math.abs(b.x - axisValue) / 2;
      const minHalfDist = mode === 'mirror'
        ? Math.max(avgDist, minGapMil / 2 + Math.max(a.box.maxX - a.x, a.x - a.box.minX, b.box.maxX - b.x, b.x - b.box.minX))
        : avgDist;
      const signA = a.x <= axisValue ? -1 : 1;
      const signB = -signA;
      const avgY = (a.y + b.y) / 2;
      ax = round2(axisValue + signA * minHalfDist);
      bx = round2(axisValue + signB * minHalfDist);
      ay = round2(avgY);
      by = round2(avgY);
    } else {
      const avgDist = Math.abs(a.y - axisValue) / 2 + Math.abs(b.y - axisValue) / 2;
      const minHalfDist = mode === 'mirror'
        ? Math.max(avgDist, minGapMil / 2 + Math.max(a.box.maxY - a.y, a.y - a.box.minY, b.box.maxY - b.y, b.y - b.box.minY))
        : avgDist;
      const signA = a.y <= axisValue ? -1 : 1;
      const signB = -signA;
      const avgX = (a.x + b.x) / 2;
      ay = round2(axisValue + signA * minHalfDist);
      by = round2(axisValue + signB * minHalfDist);
      ax = round2(avgX);
      bx = round2(avgX);
    }

    proposed.set(a.designator, { x: ax, y: ay, rotation: a.rotation });
    proposed.set(b.designator, { x: bx, y: by, rotation: b.rotation });

    const boxA = shiftBBox(a.box, ax - a.x, ay - a.y);
    const boxB = shiftBBox(b.box, bx - b.x, by - b.y);
    const ov = bboxOverlap(boxA, boxB);
    const dist = round2(Math.hypot(bx - ax, by - ay));
    const symErr = axis === 'x'
      ? round2(Math.abs((ax + bx) / 2 - axisValue))
      : round2(Math.abs((ay + by) / 2 - axisValue));

    const status = ov.gapMil < 0 ? 'collision' : ov.gapMil < minGapMil ? 'gap_violation' : 'ok';
    pairChecks.push({ a: a.designator, b: b.designator, centerDistanceMil: dist, gapMil: ov.gapMil, symmetricErrorMil: symErr, status });
  }

  // Odd unpaired target snaps onto the symmetry axis
  for (const t of targets) {
    if (used.has(t.designator)) continue;
    if (axis === 'x') proposed.set(t.designator, { x: round2(axisValue), y: t.y, rotation: t.rotation });
    else proposed.set(t.designator, { x: t.x, y: round2(axisValue), rotation: t.rotation });
  }

  // Build final bounding boxes for collision & minGap checks against all components
  const targetDesSet = new Set(targets.map((t) => t.designator));
  const finalBoxes = new Map<string, BBox>();
  for (const entry of allEntries) {
    const p = proposed.get(entry.designator);
    if (p) finalBoxes.set(entry.designator, shiftBBox(entry.box, p.x - entry.x, p.y - entry.y));
    else finalBoxes.set(entry.designator, entry.box);
  }

  const collisions: Array<{
    a: string;
    b: string;
    overlapX: number;
    overlapY: number;
    gapMil: number;
    minGapMil: number;
    severity: 'collision' | 'gap_violation';
  }> = [];

  for (let i = 0; i < allEntries.length; i++) {
    for (let j = i + 1; j < allEntries.length; j++) {
      const ea = allEntries[i];
      const eb = allEntries[j];
      // Only check pairs involving at least one target component
      if (!targetDesSet.has(ea.designator) && !targetDesSet.has(eb.designator)) continue;
      const ba = finalBoxes.get(ea.designator)!;
      const bb = finalBoxes.get(eb.designator)!;
      const ov = bboxOverlap(ba, bb);
      if (ov.gapMil < 0) {
        collisions.push({
          a: ea.designator,
          b: eb.designator,
          overlapX: ov.overlapX,
          overlapY: ov.overlapY,
          gapMil: ov.gapMil,
          minGapMil,
          severity: 'collision',
        });
      } else if (ov.gapMil < minGapMil) {
        collisions.push({
          a: ea.designator,
          b: eb.designator,
          overlapX: 0,
          overlapY: 0,
          gapMil: ov.gapMil,
          minGapMil,
          severity: 'gap_violation',
        });
      }
    }
  }

  const placements = targets.map((t) => {
    const to = proposed.get(t.designator)!;
    return {
      primitiveId: t.primitiveId,
      designator: t.designator,
      from: { x: round2(t.x), y: round2(t.y), rotation: t.rotation },
      to: { x: to.x, y: to.y, rotation: to.rotation },
      delta: { dx: round2(to.x - t.x), dy: round2(to.y - t.y) },
      bboxSource: t.bboxSource,
      applied: false,
      error: undefined as string | undefined,
    };
  });

  let applied = false;
  if (apply && authorized) {
    for (const pl of placements) {
      const entry = byDesignator.get(pl.designator);
      if (!entry) continue;
      try {
        if (typeof entry.prim.setState_X === 'function') entry.prim.setState_X(pl.to.x);
        if (typeof entry.prim.setState_Y === 'function') entry.prim.setState_Y(pl.to.y);
        if (typeof entry.prim.done === 'function') {
          await entry.prim.done();
        } else if (typeof eda?.pcb_PrimitiveComponent?.modify === 'function') {
          await eda.pcb_PrimitiveComponent.modify(entry.primitiveId, { x: pl.to.x, y: pl.to.y });
        } else {
          pl.error = 'No supported move API (setState_X/Y + done or modify) found on component primitive.';
          continue;
        }
        pl.applied = true;
        applied = true;
      } catch (err) {
        pl.error = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return {
    ok: true as const,
    result: {
      mode: apply ? 'applied' : 'preview',
      applied,
      axis,
      axisValue,
      minGapMil,
      document: doc,
      placements,
      pairChecks,
      collisions,
      missingDesignators,
      warnings,
    },
    mutated: applied,
  };
}

/**
 * High-level tool: pcb.routeBatch (`eda_pcb_route_batch`)
 * Batch routing by net, layer, lineWidth, and polyline points, with unconnected verification.
 * Explicitly returns unconnectedCheck.status = "unknown" when verification cannot be proven.
 * Preview performs zero writes; apply=true requires authorized=true.
 */
async function checkUnconnectedStatus(
  eda: any,
  expectedNets: string[]
): Promise<{
  status: 'verified' | 'unknown';
  reason?: string;
  unconnectedCount?: number;
  unconnectedNets?: string[];
  drcPassed?: boolean;
}> {
  if (typeof eda?.pcb_Drc?.check === 'function') {
    try {
      const drcRes = await eda.pcb_Drc.check(false, false, false);
      if (drcRes && typeof drcRes === 'object') {
        const list = Array.isArray(drcRes)
          ? drcRes
          : Array.isArray((drcRes as any).unconnected)
            ? (drcRes as any).unconnected
            : Array.isArray((drcRes as any).errors)
              ? (drcRes as any).errors
              : null;
        if (list !== null) {
          const unconnected = list.filter((item: any) =>
            /unconnect|ratline|open|飞线|漏连|未连接/i.test(JSON.stringify(item))
          );
          const nets = [
            ...new Set(
              unconnected
                .map((item: any) => String(item?.net ?? item?.netName ?? '').trim())
                .filter(Boolean)
            ),
          ] as string[];
          return {
            status: 'verified',
            unconnectedCount: unconnected.length,
            unconnectedNets: nets,
          };
        }
      }
      if (typeof drcRes === 'boolean') {
        return {
          status: 'unknown',
          drcPassed: drcRes,
          reason:
            'pcb_Drc.check returned only a boolean without per-net unconnected/ratline details; cannot verify zero unconnected nets.',
        };
      }
      return {
        status: 'unknown',
        reason: `pcb_Drc.check returned unrecognized shape (${typeof drcRes}); unconnected check cannot be verified.`,
      };
    } catch (err) {
      return {
        status: 'unknown',
        reason: `pcb_Drc.check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    status: 'unknown',
    reason: `No unconnected-net verification API available (eda.pcb_Drc.check missing) for nets: ${expectedNets.join(', ')}.`,
  };
}

export async function executePcbRouteBatch(eda: any, params: RouteBatchParams) {
  const apply = Boolean(params?.apply);
  const authorized = Boolean(params?.authorized);
  const authErr = requireAuthorization('pcb.routeBatch', apply, authorized);
  if (authErr) {
    return { ok: false as const, error: authErr };
  }

  const routes = Array.isArray(params?.routes) ? params.routes : [];
  if (routes.length === 0) {
    return { ok: false as const, error: 'Parameter `routes` must be a non-empty array.' };
  }

  const validationErrors: string[] = [];
  const plannedSegments: Array<{
    net: string;
    layer: number | string;
    lineWidth: number;
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    lengthMil: number;
    created?: boolean;
    primitiveId?: string;
    error?: string;
  }> = [];

  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    const net = String(r?.net ?? '').trim();
    const layer = r?.layer;
    const lineWidth = r?.lineWidth;
    const points = Array.isArray(r?.points) ? r.points : [];

    if (!net) validationErrors.push(`routes[${i}]: missing net name.`);
    if (layer === undefined || layer === null || String(layer).trim() === '') {
      validationErrors.push(`routes[${i}]: missing layer.`);
    }
    if (!isFiniteNum(lineWidth) || lineWidth <= 0) {
      validationErrors.push(`routes[${i}]: lineWidth must be a positive number.`);
    }
    if (points.length < 2) {
      validationErrors.push(`routes[${i}]: points must contain at least 2 coordinates.`);
      continue;
    }

    for (let j = 0; j < points.length - 1; j++) {
      const p1 = points[j];
      const p2 = points[j + 1];
      if (!isFiniteNum(p1?.x) || !isFiniteNum(p1?.y) || !isFiniteNum(p2?.x) || !isFiniteNum(p2?.y)) {
        validationErrors.push(`routes[${i}].points[${j}..${j + 1}]: invalid coordinate.`);
        continue;
      }
      if (p1.x === p2.x && p1.y === p2.y) continue;
      plannedSegments.push({
        net,
        layer,
        lineWidth,
        startX: round2(p1.x),
        startY: round2(p1.y),
        endX: round2(p2.x),
        endY: round2(p2.y),
        lengthMil: round2(Math.hypot(p2.x - p1.x, p2.y - p1.y)),
      });
    }
  }

  if (validationErrors.length > 0) {
    return {
      ok: false as const,
      error: `Route validation failed: ${validationErrors.join(' ')}`,
    };
  }

  const doc = await getActiveDocumentInfo(eda);
  const uniqueNets = [...new Set(plannedSegments.map((s) => s.net))];
  const totalLengthMil = round2(plannedSegments.reduce((sum, s) => sum + s.lengthMil, 0));

  let applied = false;
  let createdCount = 0;
  if (apply && authorized) {
    if (typeof eda?.pcb_PrimitiveLine?.create !== 'function') {
      return {
        ok: false as const,
        error: 'eda.pcb_PrimitiveLine.create is not available in the current EDA environment.',
      };
    }
    for (const seg of plannedSegments) {
      try {
        const res = await eda.pcb_PrimitiveLine.create(
          seg.net,
          seg.layer,
          seg.startX,
          seg.startY,
          seg.endX,
          seg.endY,
          seg.lineWidth
        );
        seg.created = true;
        applied = true;
        createdCount++;
        const pid = safeCall<string>(res, 'getState_PrimitiveId');
        if (pid) seg.primitiveId = String(pid);
      } catch (err) {
        seg.created = false;
        seg.error = err instanceof Error ? err.message : String(err);
      }
    }
  }

  const shouldVerify = params?.verifyUnconnected !== false;
  const unconnectedCheck = shouldVerify
    ? await checkUnconnectedStatus(eda, uniqueNets)
    : { status: 'unknown' as const, reason: 'Verification skipped by verifyUnconnected=false.' };

  return {
    ok: true as const,
    result: {
      mode: apply ? 'applied' : 'preview',
      applied,
      document: doc,
      routeCount: routes.length,
      segmentCount: plannedSegments.length,
      createdCount,
      totalLengthMil,
      nets: uniqueNets,
      segments: plannedSegments,
      unconnectedCheck,
    },
    mutated: applied,
  };
}

/**
 * High-level tool: pcb.labelFit (`eda_pcb_label_fit`)
 * Automatically arranges silkscreen designator labels to avoid pads with preview.
 * Preview performs zero writes; apply=true requires authorized=true.
 */
export async function executePcbLabelFit(eda: any, params: LabelFitParams) {
  const apply = Boolean(params?.apply);
  const authorized = Boolean(params?.authorized);
  const authErr = requireAuthorization('pcb.labelFit', apply, authorized);
  if (authErr) {
    return { ok: false as const, error: authErr };
  }

  const clearanceMil = isFiniteNum(params?.clearanceMil) && params.clearanceMil >= 0 ? params.clearanceMil : 8;
  const stepMil = isFiniteNum(params?.stepMil) && params.stepMil > 0 ? params.stepMil : 15;
  const maxAttempts = isFiniteNum(params?.maxAttempts) && params.maxAttempts >= 1 ? Math.floor(params.maxAttempts) : 24;
  const preferredSides: LabelSide[] =
    Array.isArray(params?.preferredSides) && params.preferredSides.length > 0
      ? params.preferredSides.filter((s): s is LabelSide =>
          s === 'top' || s === 'bottom' || s === 'left' || s === 'right'
        )
      : ['top', 'bottom', 'right', 'left'];

  const filterSet =
    Array.isArray(params?.designators) && params.designators.length > 0
      ? new Set(params.designators.map((d) => String(d).trim()).filter(Boolean))
      : null;

  const [doc, rawComps, rawPads, rawStrings, rawAttrs] = await Promise.all([
    getActiveDocumentInfo(eda),
    readArray(() => eda?.pcb_PrimitiveComponent?.getAll?.()),
    readArray(() => eda?.pcb_PrimitivePad?.getAll?.()),
    readArray(() => eda?.pcb_PrimitiveString?.getAll?.()),
    readArray(() => eda?.pcb_PrimitiveAttribute?.getAll?.()),
  ]);

  const warnings: string[] = [];
  if (doc.documentType !== 'pcb' && doc.documentType !== 'footprint') {
    warnings.push(`Active document type is "${doc.documentType}", expected "pcb".`);
  }

  const { byCompId: padsByCompId, allPadBoxes } = indexPadsByComponent(rawPads);
  const padObstacles: BBox[] = allPadBoxes.map((b) => ({
    minX: b.minX - clearanceMil,
    minY: b.minY - clearanceMil,
    maxX: b.maxX + clearanceMil,
    maxY: b.maxY + clearanceMil,
  }));

  // Map components by designator
  const compByDes = new Map<string, { x: number; y: number; box: BBox }>();
  for (const c of rawComps) {
    const des = String(safeCall(c, 'getState_Designator') ?? '').trim();
    const x = safeCall<number>(c, 'getState_X');
    const y = safeCall<number>(c, 'getState_Y');
    if (!des || !isFiniteNum(x) || !isFiniteNum(y)) continue;
    const { box } = buildComponentBBox(c, x, y, padsByCompId);
    compByDes.set(des, { x, y, box });
  }

  // Gather candidate designator label primitives from string/attribute collections
  const labelCandidates: Array<{
    prim: any;
    primitiveId: string;
    text: string;
    x: number;
    y: number;
    rotation: number;
    halfW: number;
    halfH: number;
  }> = [];
  const seenIds = new Set<string>();

  for (const prim of [...rawStrings, ...rawAttrs]) {
    const pid = String(safeCall(prim, 'getState_PrimitiveId') ?? '').trim();
    if (!pid || seenIds.has(pid)) continue;
    const text = String(
      safeCall(prim, 'getState_Text') ??
        safeCall(prim, 'getState_Content') ??
        safeCall(prim, 'getState_Value') ??
        ''
    ).trim();
    if (!text) continue;
    // Only consider designator labels matching a component (or explicitly requested)
    if (!compByDes.has(text)) continue;
    if (filterSet && !filterSet.has(text)) continue;

    const x = safeCall<number>(prim, 'getState_X');
    const y = safeCall<number>(prim, 'getState_Y');
    if (!isFiniteNum(x) || !isFiniteNum(y)) continue;

    const fontSize = safeCall<number>(prim, 'getState_FontSize') ?? 32;
    const halfH = Math.max(8, fontSize / 2);
    const halfW = Math.max(10, (text.length * fontSize * 0.6) / 2);
    const rotation = safeCall<number>(prim, 'getState_Rotation') ?? 0;

    seenIds.add(pid);
    labelCandidates.push({ prim, primitiveId: pid, text, x, y, rotation, halfW, halfH });
  }

  const placedLabelBoxes: BBox[] = [];
  const placements: Array<{
    primitiveId: string;
    designator: string;
    from: { x: number; y: number; rotation: number };
    to: { x: number; y: number; rotation: number };
    side: LabelSide | 'current' | 'unresolved';
    moved: boolean;
    clearedPads: boolean;
    unresolved?: boolean;
    applied: boolean;
    error?: string;
  }> = [];

  const collidesAny = (box: BBox): boolean => {
    for (const p of padObstacles) {
      if (bboxOverlap(box, p).gapMil < 0) return true;
    }
    for (const l of placedLabelBoxes) {
      if (bboxOverlap(box, l).gapMil < 0) return true;
    }
    return false;
  };

  let applied = false;
  let movedCount = 0;
  let unresolvedCount = 0;

  for (const lbl of labelCandidates) {
    const comp = compByDes.get(lbl.text)!;
    const curBox: BBox = {
      minX: lbl.x - lbl.halfW,
      minY: lbl.y - lbl.halfH,
      maxX: lbl.x + lbl.halfW,
      maxY: lbl.y + lbl.halfH,
    };

    let targetX = lbl.x;
    let targetY = lbl.y;
    let side: LabelSide | 'current' | 'unresolved' = 'current';
    let clearedPads = !collidesAny(curBox);
    let unresolved = false;

    if (!clearedPads) {
      let found = false;
      const rings = Math.max(1, Math.ceil(maxAttempts / Math.max(1, preferredSides.length)));
      let attempts = 0;
      outer: for (let ring = 1; ring <= rings; ring++) {
        for (const s of preferredSides) {
          if (attempts++ >= maxAttempts) break outer;
          const offset = ring * stepMil + clearanceMil;
          let cx = comp.x;
          let cy = comp.y;
          if (s === 'top') cy = comp.box.maxY + lbl.halfH + offset;
          else if (s === 'bottom') cy = comp.box.minY - lbl.halfH - offset;
          else if (s === 'right') cx = comp.box.maxX + lbl.halfW + offset;
          else cx = comp.box.minX - lbl.halfW - offset;

          const cand: BBox = {
            minX: cx - lbl.halfW,
            minY: cy - lbl.halfH,
            maxX: cx + lbl.halfW,
            maxY: cy + lbl.halfH,
          };
          if (!collidesAny(cand)) {
            targetX = round2(cx);
            targetY = round2(cy);
            side = s;
            clearedPads = true;
            found = true;
            placedLabelBoxes.push(cand);
            break outer;
          }
        }
      }
      if (!found) {
        side = 'unresolved';
        unresolved = true;
        unresolvedCount++;
        placedLabelBoxes.push(curBox);
      }
    } else {
      placedLabelBoxes.push(curBox);
    }

    const moved = targetX !== round2(lbl.x) || targetY !== round2(lbl.y);
    if (moved) movedCount++;

    const entry = {
      primitiveId: lbl.primitiveId,
      designator: lbl.text,
      from: { x: round2(lbl.x), y: round2(lbl.y), rotation: lbl.rotation },
      to: { x: targetX, y: targetY, rotation: lbl.rotation },
      side,
      moved,
      clearedPads,
      unresolved: unresolved || undefined,
      applied: false,
      error: undefined as string | undefined,
    };

    if (apply && authorized && moved && !unresolved) {
      try {
        if (typeof lbl.prim.setState_X === 'function') lbl.prim.setState_X(targetX);
        if (typeof lbl.prim.setState_Y === 'function') lbl.prim.setState_Y(targetY);
        if (typeof lbl.prim.done === 'function') {
          await lbl.prim.done();
        } else {
          entry.error = 'No supported move API (setState_X/Y + done) found on label primitive.';
          placements.push(entry);
          continue;
        }
        entry.applied = true;
        applied = true;
      } catch (err) {
        entry.error = err instanceof Error ? err.message : String(err);
      }
    }

    placements.push(entry);
  }

  return {
    ok: true as const,
    result: {
      mode: apply ? 'applied' : 'preview',
      applied,
      document: doc,
      clearanceMil,
      totalLabels: placements.length,
      movedCount,
      unresolvedCount,
      placements,
      warnings,
    },
    mutated: applied,
  };
}

/**
 * High-level tool: pcb.capabilities (`eda_pcb_capabilities`)
 * Strictly read-only inspection of available EDA PCB APIs and copper pour parameters.
 */
const PROBED_NAMESPACES = [
  'pcb_PrimitiveComponent',
  'pcb_PrimitivePad',
  'pcb_PrimitiveLine',
  'pcb_PrimitiveVia',
  'pcb_PrimitivePour',
  'pcb_PrimitiveRegion',
  'pcb_PrimitiveString',
  'pcb_PrimitiveAttribute',
  'pcb_Net',
  'pcb_Drc',
  'pcb_Layer',
  'pcb_SelectControl',
  'dmt_SelectControl',
  'dmt_Project',
  'dmt_EditorControl',
];

export async function executePcbCapabilities(eda: any, params?: CapabilitiesParams) {
  const includeMethods = params?.includeMethods !== false;
  const doc = await getActiveDocumentInfo(eda);

  const interfaces: Record<string, { available: boolean; methods?: string[] }> = {};
  for (const ns of PROBED_NAMESPACES) {
    const obj = eda?.[ns];
    const available = Boolean(obj && typeof obj === 'object');
    if (!available) {
      interfaces[ns] = { available: false };
      continue;
    }
    if (includeMethods) {
      const methods = Object.keys(obj)
        .filter((k) => typeof obj[k] === 'function')
        .sort();
      interfaces[ns] = { available: true, methods };
    } else {
      interfaces[ns] = { available: true };
    }
  }

  // Read-only inspection of existing copper pours and exposed pour parameters
  const rawPours = await readArray(() => eda?.pcb_PrimitivePour?.getAll?.());
  const pourNets = new Set<string>();
  const pourLayers = new Set<string | number>();
  const pourFillMethods = new Set<string | number>();
  const pourPriorities = new Set<number>();
  const pourClearances = new Set<number>();
  const pourLineWidths = new Set<number>();

  for (const pour of rawPours) {
    const net = String(safeCall(pour, 'getState_Net') ?? '').trim();
    if (net) pourNets.add(net);
    const layer = safeCall<string | number>(pour, 'getState_Layer');
    if (layer !== undefined) pourLayers.add(layer);
    const fillMethod = safeCall<string | number>(pour, 'getState_PourFillMethod');
    if (fillMethod !== undefined) pourFillMethods.add(fillMethod);
    const priority = safeCall<number>(pour, 'getState_PourPriority');
    if (isFiniteNum(priority)) pourPriorities.add(priority);
    const clearance = safeCall<number>(pour, 'getState_Clearance');
    if (isFiniteNum(clearance)) pourClearances.add(clearance);
    const lineWidth = safeCall<number>(pour, 'getState_LineWidth');
    if (isFiniteNum(lineWidth)) pourLineWidths.add(lineWidth);
  }

  const pourNs = eda?.pcb_PrimitivePour;
  const pourCapabilities = {
    apiAvailable: Boolean(pourNs && typeof pourNs === 'object'),
    canRead: typeof pourNs?.getAll === 'function',
    canCreate: typeof pourNs?.create === 'function',
    canModify: typeof pourNs?.modify === 'function',
    canRebuild: typeof pourNs?.rebuild === 'function' || typeof pourNs?.repour === 'function',
    existingCount: rawPours.length,
    observedParameters: {
      nets: [...pourNets].sort(),
      layers: [...pourLayers],
      fillMethods: [...pourFillMethods],
      priorities: [...pourPriorities].sort((a, b) => a - b),
      clearancesMil: pourClearances.size > 0 ? [...pourClearances].sort((a, b) => a - b) : null,
      lineWidthsMil: pourLineWidths.size > 0 ? [...pourLineWidths].sort((a, b) => a - b) : null,
    },
  };

  return {
    ok: true as const,
    result: {
      readOnly: true,
      document: doc,
      isPcbActive: doc.documentType === 'pcb' || doc.documentType === 'footprint',
      verificationCapabilities: {
        drcCheckAvailable: typeof eda?.pcb_Drc?.check === 'function',
        netlistAvailable: typeof eda?.pcb_Net?.getNetlist === 'function',
        allNetsAvailable: typeof eda?.pcb_Net?.getAllNets === 'function',
      },
      interfaces,
      pourCapabilities,
    },
    mutated: false,
  };
}
