import type {
  EdaComponentSummary,
  EdaFullDocumentContext,
  EdaFullDocumentSummary,
  EdaNetTopologyItem,
  EdaPcbPourItem,
  EdaPcbTrackItem,
  EdaPcbViaItem,
  EdaPinConnection,
} from '@jlc-acp/protocol';
import { getActiveDocumentInfo } from './selection';

const MAX_PCB_TRACKS_DETAIL = 220;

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

function roundNum(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val)
    ? Number(val.toFixed(2))
    : undefined;
}

interface ParsedNetlistComponent {
  uniqueId: string;
  designator: string;
  name?: string;
  value?: string;
  footprint?: string;
  lcsc?: string;
  manufacturerPart?: string;
  description?: string;
  pins: EdaPinConnection[];
}

async function fetchParsedNetlist(
  eda: any,
  preferPcb: boolean
): Promise<Map<string, ParsedNetlistComponent>> {
  const byDesignator = new Map<string, ParsedNetlistComponent>();
  let raw = '';

  if (preferPcb && eda?.pcb_Net?.getNetlist) {
    raw = (await eda.pcb_Net.getNetlist('JLCEDA').catch(() => '')) || '';
  }
  if (!raw && eda?.sch_Netlist?.getNetlist) {
    raw = (await eda.sch_Netlist.getNetlist('JLCEDA').catch(() => '')) || '';
  }
  if (!raw && !preferPcb && eda?.pcb_Net?.getNetlist) {
    raw = (await eda.pcb_Net.getNetlist('JLCEDA').catch(() => '')) || '';
  }

  if (!raw || typeof raw !== 'string') return byDesignator;

  try {
    const parsed = JSON.parse(raw) as {
      components?: Record<
        string,
        {
          props?: Record<string, unknown>;
          pinInfoMap?: Record<
            string,
            { name?: string; number?: string; net?: string }
          >;
        }
      >;
    };

    const comps = parsed?.components || {};
    for (const [uid, comp] of Object.entries(comps)) {
      const props = comp?.props || {};
      const designator = String(props['Designator'] ?? '').trim();
      if (!designator) continue;

      const mpn = String(
        props['Manufacturer Part'] ?? props['LCSC Part Name'] ?? ''
      ).trim();
      const rawName = String(props['Name'] ?? props['DeviceName'] ?? '').trim();
      const resolvedName =
        rawName.startsWith('={') && rawName.endsWith('}')
          ? String(props[rawName.slice(2, -1).trim()] ?? mpn ?? '')
          : rawName || mpn;

      const val = String(
        props['Value'] ??
          props['Resistance'] ??
          props['Capacitance'] ??
          props['Inductance'] ??
          ''
      ).trim();

      const footprint = String(
        props['FootprintName'] ?? props['Supplier Footprint'] ?? ''
      ).trim();
      const lcsc = String(props['Supplier Part'] ?? '').trim();
      const desc = String(props['Description'] ?? '').trim();

      const pins: EdaPinConnection[] = [];
      const pinMap = comp?.pinInfoMap || {};
      for (const [pinKey, pInfo] of Object.entries(pinMap)) {
        pins.push({
          number: String(pInfo?.number ?? pinKey),
          name: pInfo?.name ? String(pInfo.name) : undefined,
          net: pInfo?.net ? String(pInfo.net) : undefined,
        });
      }

      byDesignator.set(designator, {
        uniqueId: uid,
        designator,
        name: resolvedName || undefined,
        value: val || undefined,
        footprint: footprint || undefined,
        lcsc: lcsc || undefined,
        manufacturerPart: mpn || undefined,
        description: desc ? desc.slice(0, 120) : undefined,
        pins,
      });
    }
  } catch {
    // ignore malformed netlist
  }

  return byDesignator;
}

function buildNetTopologyFromComponents(components: EdaComponentSummary[]): {
  netMap: Map<string, EdaNetTopologyItem>;
  unconnectedPins: string[];
} {
  const netMap = new Map<string, EdaNetTopologyItem>();
  const unconnectedPins: string[] = [];

  for (const c of components) {
    if (!c.pins) continue;
    for (const pin of c.pins) {
      const pinLabel =
        pin.name && pin.name !== pin.number
          ? `${c.designator}.${pin.number}(${pin.name})`
          : `${c.designator}.${pin.number}`;

      if (!pin.net || !pin.net.trim()) {
        unconnectedPins.push(pinLabel);
        continue;
      }

      let entry = netMap.get(pin.net);
      if (!entry) {
        entry = { net: pin.net, pins: [] };
        netMap.set(pin.net, entry);
      }
      entry.pins.push(pinLabel);
    }
  }

  return { netMap, unconnectedPins };
}

function extractCanvasComponentInfo(prim: any): EdaComponentSummary {
  const primitiveId = String(safeCall(prim, 'getState_PrimitiveId') ?? '');
  const designator =
    String(safeCall(prim, 'getState_Designator') ?? '').trim() ||
    `#${primitiveId}`;
  const rawName = String(safeCall(prim, 'getState_Name') ?? '').trim();
  const mpn = String(safeCall(prim, 'getState_ManufacturerId') ?? '').trim();
  const lcsc = String(safeCall(prim, 'getState_SupplierId') ?? '').trim();
  const other =
    (safeCall<Record<string, unknown>>(prim, 'getState_OtherProperty') ?? {}) as Record<
      string,
      unknown
    >;

  const resolvedName =
    rawName.startsWith('={') && rawName.endsWith('}')
      ? String(other[rawName.slice(2, -1).trim()] ?? mpn ?? '')
      : rawName || mpn || String(other['DeviceName'] ?? '');

  const val = String(
    other['Value'] ??
      safeCall(prim, 'getState_Value') ??
      other['Resistance'] ??
      other['Capacitance'] ??
      ''
  ).trim();

  const fpRaw = safeCall<any>(prim, 'getState_Footprint');
  const footprint =
    typeof fpRaw === 'string'
      ? fpRaw
      : fpRaw?.name
        ? String(fpRaw.name)
        : String(other['FootprintName'] ?? other['Footprint'] ?? '');

  const desc = String(other['Description'] ?? '').trim();

  return {
    designator,
    primitiveId: primitiveId || undefined,
    name: resolvedName || undefined,
    value: val || undefined,
    footprint: footprint || undefined,
    lcsc: lcsc || String(other['Supplier Part'] ?? '') || undefined,
    manufacturerPart: mpn || String(other['Manufacturer Part'] ?? '') || undefined,
    description: desc ? desc.slice(0, 120) : undefined,
    layer: safeCall<string | number>(prim, 'getState_Layer'),
    x: roundNum(safeCall<number>(prim, 'getState_X')),
    y: roundNum(safeCall<number>(prim, 'getState_Y')),
    rotation: roundNum(safeCall<number>(prim, 'getState_Rotation')),
  };
}

async function readList(read: () => Promise<any[] | null>): Promise<any[]> {
  try {
    const items = await read();
    return Array.isArray(items) ? items : [];
  } catch { return []; }
}

export async function collectFullDocumentContext(
  eda: any,
  prioritizeNets?: string[]
): Promise<EdaFullDocumentContext> {
  const document = await getActiveDocumentInfo(eda);
  const isPcb =
    document.documentType === 'pcb' || document.documentType === 'footprint';

  if (!isPcb) {
    // Schematic (or Symbol) Full Context
    const [netlistMap, rawComps, rawWires] = await Promise.all([
      fetchParsedNetlist(eda, false),
      readList(() => eda?.sch_PrimitiveComponent?.getAll?.()),
      readList(() => eda?.sch_PrimitiveWire?.getAll?.()),
    ]);

    const seenDesignators = new Set<string>();
    const components: EdaComponentSummary[] = [];

    for (const prim of rawComps) {
      const base = extractCanvasComponentInfo(prim);
      seenDesignators.add(base.designator);
      const nl = netlistMap.get(base.designator);
      if (nl) {
        components.push({
          ...base,
          name: base.name || nl.name,
          value: base.value || nl.value,
          footprint: base.footprint || nl.footprint,
          lcsc: base.lcsc || nl.lcsc,
          manufacturerPart: base.manufacturerPart || nl.manufacturerPart,
          description: base.description || nl.description,
          pins: nl.pins,
        });
      } else {
        components.push(base);
      }
    }

    // Include any netlist components from multi-sheet or unenumerated primitives
    for (const [des, nl] of netlistMap.entries()) {
      if (!seenDesignators.has(des)) {
        components.push({
          designator: nl.designator,
          name: nl.name,
          value: nl.value,
          footprint: nl.footprint,
          lcsc: nl.lcsc,
          manufacturerPart: nl.manufacturerPart,
          description: nl.description,
          pins: nl.pins,
        });
      }
    }

    components.sort((a, b) =>
      a.designator.localeCompare(b.designator, undefined, { numeric: true })
    );

    const { netMap, unconnectedPins } = buildNetTopologyFromComponents(components);
    const nets = Array.from(netMap.values()).sort((a, b) =>
      a.net.localeCompare(b.net, undefined, { numeric: true })
    );

    return {
      timestamp: Date.now(),
      document,
      componentCount: components.length,
      netCount: nets.length,
      components,
      nets,
      unconnectedPins: unconnectedPins.length > 0 ? unconnectedPins : undefined,
      schematic: {
        wireCount: rawWires.length,
      },
    };
  }

  // PCB (or Footprint) Full Design Context
  const [netlistMap, rawComps, rawLines, rawVias, rawPours, rawPads, rawPcbNets] =
    await Promise.all([
      fetchParsedNetlist(eda, true),
      eda?.pcb_PrimitiveComponent?.getAll?.().catch(() => []) ?? [],
      eda?.pcb_PrimitiveLine?.getAll?.().catch(() => []) ?? [],
      eda?.pcb_PrimitiveVia?.getAll?.().catch(() => []) ?? [],
      eda?.pcb_PrimitivePour?.getAll?.().catch(() => []) ?? [],
      eda?.pcb_PrimitivePad?.getAll?.().catch(() => []) ?? [],
      eda?.pcb_Net?.getAllNets?.().catch(() => []) ?? [],
    ]);

  const seenDesignators = new Set<string>();
  const components: EdaComponentSummary[] = [];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expandBounds = (x?: number, y?: number) => {
    if (x === undefined || y === undefined) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  const layersUsedSet = new Set<string | number>();

  for (const prim of Array.isArray(rawComps) ? rawComps : []) {
    const base = extractCanvasComponentInfo(prim);
    seenDesignators.add(base.designator);
    expandBounds(base.x, base.y);
    if (base.layer !== undefined) layersUsedSet.add(base.layer);

    const nl = netlistMap.get(base.designator);
    if (nl) {
      components.push({
        ...base,
        name: base.name || nl.name,
        value: base.value || nl.value,
        footprint: base.footprint || nl.footprint,
        lcsc: base.lcsc || nl.lcsc,
        manufacturerPart: base.manufacturerPart || nl.manufacturerPart,
        description: base.description || nl.description,
        pins: nl.pins,
      });
    } else {
      components.push(base);
    }
  }

  components.sort((a, b) =>
    a.designator.localeCompare(b.designator, undefined, { numeric: true })
  );

  const { netMap, unconnectedPins } = buildNetTopologyFromComponents(components);

  // Merge PCB net lengths from `pcb_Net.getAllNets()`
  if (Array.isArray(rawPcbNets)) {
    for (const n of rawPcbNets) {
      const netName = String(n?.net ?? '').trim();
      if (!netName) continue;
      let entry = netMap.get(netName);
      if (!entry) {
        entry = { net: netName, pins: [] };
        netMap.set(netName, entry);
      }
      if (typeof n?.length === 'number') {
        entry.lengthMil = roundNum(n.length);
      }
    }
  }

  // Extract tracks & aggregate per-net routing statistics
  const allTracks: EdaPcbTrackItem[] = [];
  const netWidthsMap = new Map<string, Set<number>>();
  const netLayersMap = new Map<string, Set<string | number>>();

  for (const line of Array.isArray(rawLines) ? rawLines : []) {
    const pid = String(safeCall(line, 'getState_PrimitiveId') ?? '');
    const net = String(safeCall(line, 'getState_Net') ?? '').trim() || undefined;
    const layer = safeCall<string | number>(line, 'getState_Layer');
    const width = roundNum(safeCall<number>(line, 'getState_LineWidth'));
    const startX = roundNum(safeCall<number>(line, 'getState_StartX')) ?? 0;
    const startY = roundNum(safeCall<number>(line, 'getState_StartY')) ?? 0;
    const endX = roundNum(safeCall<number>(line, 'getState_EndX')) ?? 0;
    const endY = roundNum(safeCall<number>(line, 'getState_EndY')) ?? 0;

    expandBounds(startX, startY);
    expandBounds(endX, endY);
    if (layer !== undefined) layersUsedSet.add(layer);

    allTracks.push({
      primitiveId: pid,
      net,
      layer,
      width,
      startX,
      startY,
      endX,
      endY,
    });

    if (net) {
      let entry = netMap.get(net);
      if (!entry) {
        entry = { net, pins: [] };
        netMap.set(net, entry);
      }
      entry.trackSegments = (entry.trackSegments ?? 0) + 1;
      if (width !== undefined) {
        if (!netWidthsMap.has(net)) netWidthsMap.set(net, new Set());
        netWidthsMap.get(net)!.add(width);
      }
      if (layer !== undefined) {
        if (!netLayersMap.has(net)) netLayersMap.set(net, new Set());
        netLayersMap.get(net)!.add(layer);
      }
    }
  }

  // Extract vias
  const vias: EdaPcbViaItem[] = [];
  for (const via of Array.isArray(rawVias) ? rawVias : []) {
    const pid = String(safeCall(via, 'getState_PrimitiveId') ?? '');
    const net = String(safeCall(via, 'getState_Net') ?? '').trim() || undefined;
    const x = roundNum(safeCall<number>(via, 'getState_X')) ?? 0;
    const y = roundNum(safeCall<number>(via, 'getState_Y')) ?? 0;
    const diameter = roundNum(safeCall<number>(via, 'getState_Diameter'));
    const holeDiameter = roundNum(safeCall<number>(via, 'getState_HoleDiameter'));
    expandBounds(x, y);
    vias.push({ primitiveId: pid, net, x, y, diameter, holeDiameter });

    if (net) {
      let entry = netMap.get(net);
      if (!entry) {
        entry = { net, pins: [] };
        netMap.set(net, entry);
      }
      entry.viaCount = (entry.viaCount ?? 0) + 1;
    }
  }

  // Extract copper pours
  const pours: EdaPcbPourItem[] = [];
  for (const pour of Array.isArray(rawPours) ? rawPours : []) {
    const pid = String(safeCall(pour, 'getState_PrimitiveId') ?? '');
    const net = String(safeCall(pour, 'getState_Net') ?? '').trim() || undefined;
    const layer = safeCall<string | number>(pour, 'getState_Layer');
    const name = String(safeCall(pour, 'getState_PourName') ?? '').trim() || undefined;
    const fillMethod = safeCall<string | number>(pour, 'getState_PourFillMethod');
    const priority = roundNum(safeCall<number>(pour, 'getState_PourPriority'));
    if (layer !== undefined) layersUsedSet.add(layer);
    pours.push({ primitiveId: pid, net, layer, name, fillMethod, priority });
  }

  for (const [netName, entry] of netMap.entries()) {
    const ws = netWidthsMap.get(netName);
    if (ws && ws.size > 0) entry.trackWidths = Array.from(ws).sort((a, b) => a - b);
    const ls = netLayersMap.get(netName);
    if (ls && ls.size > 0) entry.layers = Array.from(ls);
  }

  const nets = Array.from(netMap.values()).sort((a, b) =>
    a.net.localeCompare(b.net, undefined, { numeric: true })
  );

  // Prioritize tracks on selected nets if track count exceeds MAX_PCB_TRACKS_DETAIL
  let selectedTracks = allTracks;
  let tracksTruncated = false;
  if (allTracks.length > MAX_PCB_TRACKS_DETAIL) {
    tracksTruncated = true;
    const prioSet = new Set((prioritizeNets || []).filter(Boolean));
    const prioTracks = allTracks.filter((t) => t.net && prioSet.has(t.net));
    const otherTracks = allTracks.filter((t) => !t.net || !prioSet.has(t.net));
    selectedTracks = [...prioTracks, ...otherTracks].slice(0, MAX_PCB_TRACKS_DETAIL);
  }

  const boardBoundsMil =
    Number.isFinite(minX) && Number.isFinite(maxX)
      ? {
          minX: roundNum(minX)!,
          minY: roundNum(minY)!,
          maxX: roundNum(maxX)!,
          maxY: roundNum(maxY)!,
          // 1 mil = 0.0254 mm
          widthMm: Number(((maxX - minX) * 0.0254).toFixed(2)),
          heightMm: Number(((maxY - minY) * 0.0254).toFixed(2)),
        }
      : undefined;

  return {
    timestamp: Date.now(),
    document,
    componentCount: components.length,
    netCount: nets.length,
    components,
    nets,
    unconnectedPins: unconnectedPins.length > 0 ? unconnectedPins : undefined,
    pcb: {
      boardBoundsMil,
      layersUsed: Array.from(layersUsedSet),
      trackCount: allTracks.length,
      viaCount: vias.length,
      pourCount: pours.length,
      padCount: Array.isArray(rawPads) ? rawPads.length : 0,
      tracks: selectedTracks,
      tracksTruncated: tracksTruncated || undefined,
      vias,
      pours,
    },
  };
}

export function summarizeFullDocumentContext(
  ctx: EdaFullDocumentContext
): EdaFullDocumentSummary {
  return {
    documentType: ctx.document.documentType,
    documentName: ctx.document.name,
    componentCount: ctx.componentCount,
    netCount: ctx.netCount,
    wireCount: ctx.schematic?.wireCount,
    trackCount: ctx.pcb?.trackCount,
    viaCount: ctx.pcb?.viaCount,
    pourCount: ctx.pcb?.pourCount,
  };
}
