import type {
  EdaDocumentInfo,
  EdaDocumentType,
  EdaPrimitiveContext,
  EdaSelectionContext,
} from '@jlc-acp/protocol';

const MAX_PRIMITIVES = 120;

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

/**
 * Aligned with official JLCEDA Pro v4.1 `EDMT_EditorDocumentType` enum:
 * - SCHEMATIC_PAGE = 1, SIMULATION_SCHEMATIC_PAGE_NGSPICE = 8, SIMULATION_SCHEMATIC_PAGE_SIMULIDE = 9
 * - SYMBOL_COMPONENT = 2, SYMBOL_CBB = 17, SYMBOL_NET_FLAG = 18..25, 7, 32
 * - PCB = 3, PCB_2D_PREVIEW = 12, PCB_3D_PREVIEW = 15
 * - FOOTPRINT = 4
 */
export function classifyDocumentType(rawType: unknown): EdaDocumentType {
  if (typeof rawType === 'number') {
    if (rawType === 1 || rawType === 8 || rawType === 9) return 'schematic';
    if (rawType === 3 || rawType === 12 || rawType === 15) return 'pcb';
    if (
      rawType === 2 ||
      rawType === 7 ||
      (rawType >= 17 && rawType <= 25) ||
      rawType === 32
    ) {
      return 'symbol';
    }
    if (rawType === 4) return 'footprint';
    return 'unknown';
  }

  const s = String(rawType ?? '').trim().toLowerCase();
  if (!s) return 'unknown';
  const asNum = Number(s);
  if (!Number.isNaN(asNum)) return classifyDocumentType(asNum);

  if (s.includes('schematic') || s === 'sch') return 'schematic';
  if (s.includes('pcb')) return 'pcb';
  if (s.includes('symbol') || s === 'sym') return 'symbol';
  if (s.includes('footprint') || s === 'fp') return 'footprint';
  return 'unknown';
}

function resolveDocumentNameFromProject(projInfo: any, docUuid?: string): string | undefined {
  if (!projInfo || !docUuid || !Array.isArray(projInfo.data)) return undefined;
  for (const item of projInfo.data) {
    if (item?.uuid === docUuid && item?.name) return String(item.name);
    if (item?.pcb?.uuid === docUuid && item?.pcb?.name) return String(item.pcb.name);
    const pages: any[] | undefined = item?.schematic?.page;
    if (Array.isArray(pages)) {
      for (const pageItem of pages) {
        if (pageItem?.uuid === docUuid && pageItem?.name) {
          return item?.schematic?.name
            ? `${item.schematic.name}/${pageItem.name}`
            : String(pageItem.name);
        }
      }
    }
  }
  return undefined;
}

export async function getActiveDocumentInfo(eda: any): Promise<EdaDocumentInfo> {
  let docInfo: any = undefined;
  try {
    if (eda?.dmt_SelectControl?.getCurrentDocumentInfo) {
      docInfo = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    }
  } catch {
    // ignore
  }

  let projInfo: any = undefined;
  try {
    if (eda?.dmt_Project?.getCurrentProjectInfo) {
      projInfo = await eda.dmt_Project.getCurrentProjectInfo();
    }
  } catch {
    // ignore
  }

  const rawType = docInfo?.documentType ?? docInfo?.docType ?? docInfo?.type;
  const documentType = classifyDocumentType(rawType);
  const uuid = docInfo?.uuid ? String(docInfo.uuid) : undefined;
  const resolvedDocName =
    (docInfo?.name ? String(docInfo.name) : undefined) ??
    resolveDocumentNameFromProject(projInfo, uuid);

  const projectName = projInfo?.friendlyName
    ? String(projInfo.friendlyName)
    : projInfo?.name
      ? String(projInfo.name)
      : undefined;

  const projectUuid = projInfo?.uuid
    ? String(projInfo.uuid)
    : docInfo?.parentProjectUuid
      ? String(docInfo.parentProjectUuid)
      : undefined;

  return {
    uuid,
    tabId: docInfo?.tabId ? String(docInfo.tabId) : undefined,
    name: resolvedDocName,
    documentType,
    rawType:
      typeof rawType === 'number' || typeof rawType === 'string' ? rawType : undefined,
    projectUuid,
    projectName,
  };
}

function roundNum(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val)
    ? Number(val.toFixed(3))
    : undefined;
}

function extractPrimitive(prim: any): EdaPrimitiveContext {
  const primitiveId = String(
    safeCall(prim, 'getState_PrimitiveId') ??
      prim?.primitiveId ??
      prim?.id ??
      'unknown'
  );
  const primitiveType = String(
    safeCall(prim, 'getState_PrimitiveType') ??
      prim?.primitiveType ??
      prim?.type ??
      'Primitive'
  );

  const designator = safeCall<string>(prim, 'getState_Designator');
  const name = safeCall<string>(prim, 'getState_Name');
  const net = safeCall<string>(prim, 'getState_Net');
  const padNumber = safeCall<string>(prim, 'getState_PadNumber');
  const layer = safeCall<string | number>(prim, 'getState_Layer');
  const x = roundNum(safeCall<number>(prim, 'getState_X'));
  const y = roundNum(safeCall<number>(prim, 'getState_Y'));
  const startX = roundNum(safeCall<number>(prim, 'getState_StartX'));
  const startY = roundNum(safeCall<number>(prim, 'getState_StartY'));
  const endX = roundNum(safeCall<number>(prim, 'getState_EndX'));
  const endY = roundNum(safeCall<number>(prim, 'getState_EndY'));
  const rotation = roundNum(safeCall<number>(prim, 'getState_Rotation'));
  const uniqueId = safeCall<string>(prim, 'getState_UniqueId');
  const lineWidth = roundNum(safeCall<number>(prim, 'getState_LineWidth'));
  const supplierId = safeCall<string>(prim, 'getState_SupplierId');
  const manufacturerId = safeCall<string>(prim, 'getState_ManufacturerId');

  const component = safeCall<any>(prim, 'getState_Component');
  const footprint = safeCall<any>(prim, 'getState_Footprint');
  const otherProperty = safeCall<Record<string, unknown>>(prim, 'getState_OtherProperty');

  const attributes: Record<string, string | number | boolean | null> = {};
  if (otherProperty && typeof otherProperty === 'object') {
    for (const [k, v] of Object.entries(otherProperty)) {
      if (
        v === null ||
        typeof v === 'string' ||
        typeof v === 'number' ||
        typeof v === 'boolean'
      ) {
        attributes[k] = v;
      }
    }
  }

  const value =
    (typeof attributes['Value'] === 'string' ? attributes['Value'] : undefined) ??
    safeCall<string>(prim, 'getState_Value') ??
    safeCall<string>(prim, 'getState_Text') ??
    safeCall<string>(prim, 'getState_Content');

  const footprintStr =
    typeof footprint === 'string'
      ? footprint
      : footprint?.name
        ? String(footprint.name)
        : typeof attributes['Footprint'] === 'string'
          ? attributes['Footprint']
          : undefined;

  const deviceStr =
    typeof component === 'string'
      ? component
      : component?.name
        ? String(component.name)
        : typeof attributes['Device'] === 'string'
          ? attributes['Device']
          : undefined;

  const lcscStr =
    supplierId ||
    (typeof attributes['Supplier Part'] === 'string' ? attributes['Supplier Part'] : undefined) ||
    (typeof attributes['LCSC Part Name'] === 'string' ? attributes['LCSC Part Name'] : undefined);

  const mpnStr =
    manufacturerId ||
    (typeof attributes['Manufacturer Part'] === 'string'
      ? attributes['Manufacturer Part']
      : undefined);

  // In JLCEDA Pro PCB components, `getState_Name()` often returns template `={Manufacturer Part}`
  const resolvedName =
    name && name.startsWith('={') && name.endsWith('}')
      ? (() => {
          const propKey = name.slice(2, -1).trim();
          const fromAttr = attributes[propKey];
          if (typeof fromAttr === 'string' && fromAttr) return fromAttr;
          if (propKey === 'Manufacturer Part' && mpnStr) return mpnStr;
          return mpnStr || undefined;
        })()
      : name;

  return {
    primitiveId,
    primitiveType,
    designator: designator || undefined,
    name: resolvedName || undefined,
    value: value || undefined,
    net: net || undefined,
    padNumber: padNumber || undefined,
    layer: layer !== undefined ? layer : undefined,
    x,
    y,
    startX,
    startY,
    endX,
    endY,
    rotation,
    lineWidth,
    footprint: footprintStr || undefined,
    device: deviceStr || undefined,
    supplierId: lcscStr || undefined,
    manufacturerId: mpnStr || undefined,
    uniqueId: uniqueId || undefined,
    attributes: Object.keys(attributes).length > 0 ? attributes : undefined,
  };
}

export async function collectSelectionContext(eda: any): Promise<EdaSelectionContext> {
  const document = await getActiveDocumentInfo(eda);
  let rawList: any[] = [];
  let mousePosition: { x: number; y: number } | undefined = undefined;

  const isSchLike = document.documentType === 'schematic' || document.documentType === 'symbol';
  const isPcbLike = document.documentType === 'pcb' || document.documentType === 'footprint';

  try {
    if (isSchLike && eda?.sch_SelectControl?.getAllSelectedPrimitives) {
      rawList = (await eda.sch_SelectControl.getAllSelectedPrimitives()) ?? [];
      const pos = await eda.sch_SelectControl.getCurrentMousePosition?.().catch(() => undefined);
      if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
        mousePosition = { x: roundNum(pos.x)!, y: roundNum(pos.y)! };
      }
    } else if (isPcbLike && eda?.pcb_SelectControl?.getAllSelectedPrimitives) {
      rawList = (await eda.pcb_SelectControl.getAllSelectedPrimitives()) ?? [];
      const pos = await eda.pcb_SelectControl.getCurrentMousePosition?.().catch(() => undefined);
      if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
        mousePosition = { x: roundNum(pos.x)!, y: roundNum(pos.y)! };
      }
    } else if (document.documentType === 'unknown') {
      if (eda?.sch_SelectControl?.getAllSelectedPrimitives) {
        const schList = await eda.sch_SelectControl.getAllSelectedPrimitives().catch(() => []);
        if (Array.isArray(schList) && schList.length > 0) {
          rawList = schList;
          document.documentType = 'schematic';
        }
      }
      if (rawList.length === 0 && eda?.pcb_SelectControl?.getAllSelectedPrimitives) {
        const pcbList = await eda.pcb_SelectControl.getAllSelectedPrimitives().catch(() => []);
        if (Array.isArray(pcbList) && pcbList.length > 0) {
          rawList = pcbList;
          document.documentType = 'pcb';
        }
      }
    }
  } catch {
    // ignore transient canvas errors
  }

  const total = Array.isArray(rawList) ? rawList.length : 0;
  const sliced = Array.isArray(rawList) ? rawList.slice(0, MAX_PRIMITIVES) : [];
  const primitives = sliced.map(extractPrimitive);

  return {
    timestamp: Date.now(),
    document,
    selectedCount: total,
    primitives,
    mousePosition,
    truncated: total > MAX_PRIMITIVES ? true : undefined,
  };
}

export function selectionSignature(ctx: EdaSelectionContext): string {
  const ids = ctx.primitives
    .map(
      (p) =>
        `${p.primitiveType}:${p.primitiveId}:${p.designator ?? ''}:${p.value ?? ''}:${p.net ?? ''}:${p.x ?? p.startX ?? ''},${p.y ?? p.startY ?? ''}`
    )
    .join('|');
  return `${ctx.document.documentType}:${ctx.document.uuid ?? ''}:${ctx.selectedCount}:${ids}`;
}
