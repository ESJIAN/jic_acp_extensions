export type EdaDocumentType = 'schematic' | 'pcb' | 'symbol' | 'footprint' | 'unknown';

export interface EdaDocumentInfo {
  uuid?: string;
  tabId?: string;
  name?: string;
  documentType: EdaDocumentType;
  projectUuid?: string;
  projectName?: string;
  rawType?: string | number;
}

export function documentKey(doc?: EdaDocumentInfo): string {
  return doc?.uuid || JSON.stringify([doc?.projectUuid || doc?.projectName, doc?.documentType, doc?.tabId || doc?.name]);
}

export interface EdaPrimitiveContext {
  primitiveId: string;
  primitiveType: string;
  designator?: string;
  name?: string;
  value?: string;
  net?: string;
  padNumber?: string;
  layer?: string | number;
  x?: number;
  y?: number;
  startX?: number;
  startY?: number;
  endX?: number;
  endY?: number;
  rotation?: number;
  lineWidth?: number;
  footprint?: string;
  device?: string;
  supplierId?: string;
  manufacturerId?: string;
  uniqueId?: string;
  attributes?: Record<string, string | number | boolean | null>;
}

export interface EdaSelectionContext {
  timestamp: number;
  document: EdaDocumentInfo;
  selectedCount: number;
  primitives: EdaPrimitiveContext[];
  mousePosition?: { x: number; y: number };
  truncated?: boolean;
}

export interface EdaPinConnection {
  number: string;
  name?: string;
  net?: string;
}

export interface EdaComponentSummary {
  designator: string;
  primitiveId?: string;
  name?: string;
  value?: string;
  footprint?: string;
  lcsc?: string;
  manufacturerPart?: string;
  description?: string;
  layer?: string | number;
  x?: number;
  y?: number;
  rotation?: number;
  pins?: EdaPinConnection[];
}

export interface EdaNetTopologyItem {
  net: string;
  pins: string[];
  trackSegments?: number;
  viaCount?: number;
  trackWidths?: number[];
  layers?: Array<string | number>;
  lengthMil?: number;
}

export interface EdaPcbTrackItem {
  primitiveId: string;
  net?: string;
  layer?: string | number;
  width?: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export interface EdaPcbViaItem {
  primitiveId: string;
  net?: string;
  x: number;
  y: number;
  diameter?: number;
  holeDiameter?: number;
}

export interface EdaPcbPourItem {
  primitiveId: string;
  net?: string;
  layer?: string | number;
  name?: string;
  fillMethod?: string | number;
  priority?: number;
}

export interface EdaFullDocumentContext {
  timestamp: number;
  document: EdaDocumentInfo;
  componentCount: number;
  netCount: number;
  components: EdaComponentSummary[];
  nets: EdaNetTopologyItem[];
  unconnectedPins?: string[];
  schematic?: {
    wireCount: number;
  };
  pcb?: {
    boardBoundsMil?: {
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
      widthMm: number;
      heightMm: number;
    };
    layersUsed?: Array<string | number>;
    trackCount: number;
    viaCount: number;
    pourCount: number;
    padCount: number;
    tracks?: EdaPcbTrackItem[];
    tracksTruncated?: boolean;
    vias?: EdaPcbViaItem[];
    pours?: EdaPcbPourItem[];
  };
}

export interface EdaFullDocumentSummary {
  documentType: EdaDocumentType;
  documentName?: string;
  componentCount: number;
  netCount: number;
  trackCount?: number;
  viaCount?: number;
  pourCount?: number;
  wireCount?: number;
}

export type DockMode = 'right' | 'right-beside-props' | 'left' | 'center';

export interface AgentConfig {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  attachSelection: boolean;
  attachFullDocument: boolean;
  includeFullJson: boolean;
  autoApprovePermissions?: boolean;
  enableOfficialLcedaMcp?: boolean;
  defaultDockMode?: DockMode;
}

export interface AgentPreset {
  id: string;
  label: string;
  command: string;
  args: string[];
  available: boolean;
  description?: string;
}

export interface AgentModelOption {
  modelId: string;
  name: string;
  description?: string;
}

export interface AgentModeOption {
  id: string;
  name: string;
  description?: string;
}

export interface BridgeStatus {
  bridgeVersion: string;
  port: number;
  edaConnected: boolean;
  edaTransport?: 'extension' | 'panel' | 'cli' | 'none';
  agentState: 'idle' | 'starting' | 'ready' | 'busy' | 'error' | 'stopped';
  agentError?: string;
  agentCommand?: string;
  agentArgs?: string[];
  agentCwd?: string;
  attachSelection?: boolean;
  attachFullDocument?: boolean;
  includeFullJson?: boolean;
  autoApprovePermissions?: boolean;
  enableOfficialLcedaMcp?: boolean;
  defaultDockMode?: DockMode;
  agentInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
  sessionId?: string;
  currentModelId?: string;
  availableModels?: AgentModelOption[];
  currentModeId?: string;
  availableModes?: AgentModeOption[];
  mcpEnabled: boolean;
  officialLcedaMcpAvailable?: boolean;
  selectionCount: number;
  fullDocSummary?: EdaFullDocumentSummary;
  presets?: AgentPreset[];
}

export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOptionKind | string;
}

export interface PermissionRequestPayload {
  requestId: string;
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
  };
  options: PermissionOption[];
}

export interface SessionUpdatePayload {
  sessionId: string;
  update: {
    sessionUpdate: string;
    content?: {
      type: string;
      text?: string;
      [key: string]: unknown;
    };
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
    rawOutput?: unknown;
    locations?: Array<{ path?: string; line?: number }>;
    entries?: unknown[];
    [key: string]: unknown;
  };
}

export type EdaRpcMethod =
  | 'eda_get_selection'
  | 'eda_get_full_document_context'
  | 'eda_get_active_document'
  | 'eda_select_primitives'
  | 'eda_highlight_primitives'
  | 'eda_call_api'
  | 'eda_modify_primitives'
  | 'eda_execute_js'
  | 'eda_pcb_align_check'
  | 'eda_pcb_route_batch'
  | 'eda_pcb_label_fit'
  | 'eda_pcb_capabilities'
  | 'eda_doc_context';

export interface EdaRpcRequest {
  type: 'eda:rpc_request';
  id: string;
  method: EdaRpcMethod;
  params?: Record<string, unknown>;
}

export interface EdaRpcResponse {
  type: 'eda:rpc_response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** Messages sent from EasyEDA Pro extension (or IFrame panel) to Bridge */
export interface AgentSkill {
  name: string;
  description: string;
  path: string;
  source: string;
  kind: 'skill';
}

export interface PromptImageAttachment {
  name?: string;
  mimeType: string;
  data: string;
}

export type ClientToBridgeMessage =
  | { type: 'skills:refresh' }
  | { type: 'file:load_local_image'; requestId: string; path: string }
  | { type: 'file:open_local'; path: string; revealInExplorer?: boolean }
  | { type: 'hello'; role: 'extension' | 'panel'; hasEda?: boolean; version?: string }
  | { type: 'context:update'; context: EdaSelectionContext }
  | { type: 'context:request_refresh' }
  | {
      type: 'eda:locate_primitive';
      primitiveId: string;
      x?: number;
      y?: number;
    }
  | {
      type: 'eda:dock_panel';
      dockMode: DockMode;
    }
  | { type: 'agent:configure'; config: AgentConfig; restart?: boolean }
  | { type: 'config:update'; config: Partial<AgentConfig> }
  | { type: 'agent:set_model'; modelId: string }
  | { type: 'agent:set_mode'; modeId: string }
  | { type: 'agent:start' }
  | { type: 'agent:stop' }
  | { type: 'agent:new_session' }
  | {
      type: 'chat:prompt';
      text: string;
      attachSelection?: boolean;
      attachFullDocument?: boolean;
      selectionOverride?: EdaSelectionContext | null;
      explicitSelection?: boolean;
      explicitFullDocument?: boolean;
      skills?: Pick<AgentSkill, 'name' | 'path'>[];
      images?: PromptImageAttachment[];
      fullDocumentOverride?: EdaFullDocumentContext | null;
    }
  | { type: 'chat:cancel' }
  | { type: 'prompt:cancel' }
  | {
      type: 'chat:permission_response';
      requestId: string;
      outcome:
        | { outcome: 'selected'; optionId: string }
        | { outcome: 'cancelled' };
    }
  | EdaRpcResponse;

/** Messages sent from Bridge to EasyEDA Pro extension (or IFrame panel) */
export type BridgeToClientMessage =
  | { type: 'agent:skills'; agent: string; skills: AgentSkill[] }
  | { type: 'file:local_image_loaded'; requestId: string; path: string; ok: boolean; dataUrl?: string; sizeBytes?: number; error?: string }
  | { type: 'bridge:status'; status: BridgeStatus }
  | { type: 'context:updated'; context: EdaSelectionContext }
  | { type: 'full_context:summary'; summary: EdaFullDocumentSummary }
  | { type: 'context:request_refresh' }
  | { type: 'eda:dock_panel'; dockMode: DockMode }
  | { type: 'session:event'; payload: SessionUpdatePayload }
  | {
      type: 'session:prompt_started';
      promptId: string;
      attachedCount: number;
      attachedFullDoc: boolean;
      attachedImagesCount?: number;
      text: string;
    }
  | { type: 'session:prompt_finished'; promptId: string; stopReason?: string; error?: string }
  | { type: 'session:permission_request'; payload: PermissionRequestPayload }
  | { type: 'session:permission_resolved'; requestId: string }
  | { type: 'session:mode_changed'; currentModeId: string; availableModes?: AgentModeOption[] }
  | { type: 'agent:stderr'; text: string }
  | { type: 'agent:log'; level: 'info' | 'warn' | 'error'; text: string }
  | EdaRpcRequest;

/** Format selected EasyEDA primitives as a crisp context block for ACP session/prompt */
export function formatSelectionContextText(
  context: EdaSelectionContext,
  includeFullJson = true
): string {
  const doc = context.document;
  const headerLines = [
    '=== [1] EasyEDA Pro (嘉立创EDA 专业版) User Mouse-Selected Objects (用户当前选中目标) ===',
    `Active Document: ${doc.documentType}${doc.rawType !== undefined ? ` (enum=${doc.rawType})` : ''} · ${doc.name || '(untitled)'}${doc.uuid ? ` [uuid: ${doc.uuid}]` : ''}`,
  ];
  if (doc.projectName || doc.projectUuid) {
    headerLines.push(
      `Project: ${doc.projectName || '(unnamed)'}${doc.projectUuid ? ` [uuid: ${doc.projectUuid}]` : ''}`
    );
  }
  if (context.mousePosition) {
    headerLines.push(`Mouse Canvas Position: (${context.mousePosition.x}, ${context.mousePosition.y})`);
  }
  headerLines.push(`Selected Objects Count: ${context.selectedCount}`);

  if (context.primitives.length === 0) {
    headerLines.push('(No specific primitive is currently selected by mouse.)');
    headerLines.push('=== End Mouse-Selected Objects ===');
    return headerLines.join('\n');
  }

  headerLines.push('', 'Selected Items:');
  for (const p of context.primitives) {
    const parts: string[] = [];
    if (p.designator) parts.push(p.designator);
    if (p.padNumber) parts.push(`Pad#${p.padNumber}`);
    parts.push(`[${p.primitiveType}]`);
    parts.push(`id=${p.primitiveId}`);
    if (p.name) parts.push(`name="${p.name}"`);
    if (p.value) parts.push(`value="${p.value}"`);
    if (p.supplierId) parts.push(`lcsc="${p.supplierId}"`);
    if (p.net) parts.push(`net="${p.net}"`);
    if (p.layer !== undefined) parts.push(`layer=${p.layer}`);
    if (p.footprint) parts.push(`footprint="${p.footprint}"`);
    if (p.x !== undefined && p.y !== undefined) {
      parts.push(`pos=(${p.x}, ${p.y})`);
    } else if (p.startX !== undefined && p.startY !== undefined) {
      parts.push(`line=(${p.startX},${p.startY})->(${p.endX ?? '?'},${p.endY ?? '?'})`);
    }
    if (p.lineWidth !== undefined) parts.push(`width=${p.lineWidth}`);
    if (p.rotation !== undefined) parts.push(`rot=${p.rotation}`);
    headerLines.push(`- ${parts.join(' ')}`);
  }

  if (includeFullJson) {
    headerLines.push(
      '',
      'Selected Primitives JSON:',
      '```json',
      JSON.stringify(context.primitives),
      '```'
    );
  }

  headerLines.push('=== End Mouse-Selected Objects ===');
  return headerLines.join('\n');
}

/** Format the entire Schematic (all components + pin-to-net topology) or entire PCB (components + nets + tracks + vias + pours) */
export function formatFullDocumentContextText(full: EdaFullDocumentContext): string {
  const doc = full.document;
  const isPcb = doc.documentType === 'pcb' || doc.documentType === 'footprint';
  const title = isPcb
    ? '=== [2] Full PCB Design Context (当前 PCB 全局器件布局 + 网络连接 + 走线/过孔/覆铜全量信息) ==='
    : '=== [2] Full Schematic Context (当前原理图全局所有元件信息 + 完整引脚网络连接表) ===';

  const lines: string[] = [
    title,
    `Project: ${doc.projectName || '(unnamed)'} | Document: ${doc.name || '(untitled)'} (${doc.documentType})`,
    `Totals: ${full.componentCount} Components, ${full.netCount} Electrical Nets`,
  ];

  if (full.schematic) {
    lines.push(`Schematic Wires: ${full.schematic.wireCount}`);
  }

  if (full.pcb) {
    const p = full.pcb;
    if (p.boardBoundsMil) {
      const b = p.boardBoundsMil;
      lines.push(
        `Board Extent: ${b.widthMm}mm × ${b.heightMm}mm [mil bounds: (${b.minX}, ${b.minY}) to (${b.maxX}, ${b.maxY})]`
      );
    }
    if (p.layersUsed && p.layersUsed.length > 0) {
      lines.push(`Active Layers: ${p.layersUsed.join(', ')}`);
    }
    lines.push(
      `PCB Physical Primitives: ${p.trackCount} Track Segments, ${p.viaCount} Vias, ${p.pourCount} Copper Pours, ${p.padCount} Standalone Pads`
    );
  }

  // 1. All Components List
  lines.push('', `--- All Components (${full.components.length}) ---`);
  for (const c of full.components) {
    const fields: string[] = [`- ${c.designator}`];
    if (c.name) fields.push(`model="${c.name}"`);
    if (c.value && c.value !== c.name) fields.push(`val="${c.value}"`);
    if (c.lcsc) fields.push(`lcsc=${c.lcsc}`);
    if (c.footprint) fields.push(`fp="${c.footprint}"`);
    if (c.layer !== undefined) fields.push(`layer=${c.layer}`);
    if (c.x !== undefined && c.y !== undefined) fields.push(`pos=(${c.x},${c.y})`);
    if (c.rotation !== undefined) fields.push(`rot=${c.rotation}`);
    if (c.primitiveId) fields.push(`id=${c.primitiveId}`);
    if (c.description) fields.push(`desc="${c.description}"`);
    lines.push(fields.join(' '));
  }

  // 2. Complete Pin-to-Net Electrical Connectivity (Netlist)
  if (full.nets.length > 0) {
    lines.push('', `--- Complete Electrical Netlist / Connections (${full.nets.length} Nets) ---`);
    for (const n of full.nets) {
      const extra: string[] = [];
      if (n.trackSegments !== undefined && n.trackSegments > 0) {
        extra.push(`tracks=${n.trackSegments}`);
      }
      if (n.trackWidths && n.trackWidths.length > 0) {
        extra.push(`widths=[${n.trackWidths.join(',')}]mil`);
      }
      if (n.layers && n.layers.length > 0) {
        extra.push(`layers=[${n.layers.join(',')}]`);
      }
      if (n.viaCount !== undefined && n.viaCount > 0) {
        extra.push(`vias=${n.viaCount}`);
      }
      if (n.lengthMil !== undefined && n.lengthMil > 0) {
        extra.push(`len=${n.lengthMil}mil`);
      }
      const metaSuffix = extra.length > 0 ? ` (${extra.join(', ')})` : '';
      lines.push(`- ${n.net}${metaSuffix}: ${n.pins.join(', ') || '(no component pins)'}`);
    }
  }

  if (full.unconnectedPins && full.unconnectedPins.length > 0) {
    lines.push('', `--- Unconnected Component Pins (${full.unconnectedPins.length}) ---`);
    lines.push(full.unconnectedPins.join(', '));
  }

  // 3. PCB Copper Pours, Vias, and Track Geometry
  if (full.pcb) {
    if (full.pcb.pours && full.pcb.pours.length > 0) {
      lines.push('', `--- PCB Copper Pours (${full.pcb.pours.length}) ---`);
      for (const pour of full.pcb.pours) {
        lines.push(
          `- id=${pour.primitiveId} net="${pour.net || ''}" layer=${pour.layer ?? '?'} name="${pour.name || ''}" priority=${pour.priority ?? 0}`
        );
      }
    }
    if (full.pcb.vias && full.pcb.vias.length > 0) {
      lines.push('', `--- PCB Vias (${full.pcb.vias.length}) ---`);
      for (const v of full.pcb.vias.slice(0, 120)) {
        lines.push(
          `- id=${v.primitiveId} net="${v.net || ''}" pos=(${v.x},${v.y}) dia=${v.diameter ?? '?'} hole=${v.holeDiameter ?? '?'}`
        );
      }
    }
    if (full.pcb.tracks && full.pcb.tracks.length > 0) {
      lines.push(
        '',
        `--- PCB Track Segments (${full.pcb.tracks.length}${full.pcb.tracksTruncated ? ', prioritized subset' : ''}) ---`
      );
      for (const t of full.pcb.tracks) {
        lines.push(
          `- id=${t.primitiveId} net="${t.net || ''}" L${t.layer ?? '?'} W${t.width ?? '?'} (${t.startX},${t.startY})->(${t.endX},${t.endY})`
        );
      }
    }
  }

  lines.push(
    isPcb
      ? '=== End Full PCB Design Context ==='
      : '=== End Full Schematic Context ==='
  );
  return lines.join('\n');
}

export const DEFAULT_BRIDGE_PORT = 49630;
export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
