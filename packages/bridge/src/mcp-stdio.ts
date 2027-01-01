import readline from 'node:readline';

const BRIDGE_RPC_URL = process.env.JLC_ACP_RPC_URL || 'http://127.0.0.1:49630/internal/rpc';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

const VALID_TOOL_NAMES = new Set([
  'eda_get_selection',
  'eda_get_full_document_context',
  'eda_get_active_document',
  'eda_select_primitives',
  'eda_highlight_primitives',
  'eda_modify_primitives',
  'eda_call_api',
  'eda_execute_js',
  'eda_pcb_align_check',
  'eda_pcb_route_batch',
  'eda_pcb_label_fit',
  'eda_pcb_capabilities',
  'eda_doc_context',
]);

const TOOLS = [
  {
    name: 'eda_get_selection',
    description:
      'Get the exact objects currently selected by the user mouse on the active EasyEDA Pro (嘉立创EDA 专业版) schematic or PCB canvas, including primitiveId, designator, value, LCSC supplierId, net, layer, footprint, and coordinates.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'eda_get_full_document_context',
    description:
      'Get the complete global context of the currently active EasyEDA Pro schematic (all components, values, LCSC part numbers, and complete pin-to-net electrical netlist connections) OR active PCB (board dimensions, all placed components, complete pin-to-net connectivity, net routing widths/layers/lengths, vias, copper pours, and track segments).',
    inputSchema: {
      type: 'object',
      properties: {
        prioritizeNets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of net names to prioritize when listing detailed PCB track segments.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'eda_get_active_document',
    description:
      'Get metadata about the currently active document (schematic/PCB/symbol/footprint name, uuid, tabId, project, and current mouse position) in EasyEDA Pro.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'eda_select_primitives',
    description:
      'Programmatically select one or more primitives by primitiveId on the active EasyEDA Pro schematic or PCB canvas, and optionally zoom the viewport to fit them.',
    inputSchema: {
      type: 'object',
      properties: {
        primitiveIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of primitiveId strings to select on the active canvas.',
        },
        zoom: {
          type: 'boolean',
          description: 'Whether to zoom the editor viewport to the selected primitives (default: true).',
        },
      },
      required: ['primitiveIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'eda_highlight_primitives',
    description:
      'Draw temporary visual indicator markers (circles/points/rectangles) on the active EasyEDA Pro canvas to highlight components, pads, or DRC issues for the user, or clear existing markers.',
    inputSchema: {
      type: 'object',
      properties: {
        markers: {
          type: 'array',
          description:
            'Markers to render on the canvas (schematic unit: 0.01 inch; PCB unit: mil). Omit or pass empty with clear=true to remove markers.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['point', 'circle', 'rectangle'] },
              x: { type: 'number' },
              y: { type: 'number' },
              r: { type: 'number' },
              left: { type: 'number' },
              right: { type: 'number' },
              top: { type: 'number' },
              bottom: { type: 'number' },
            },
            required: ['type'],
          },
        },
        zoom: {
          type: 'boolean',
          description: 'Automatically zoom viewport to the indicator markers (default: false).',
        },
        clear: {
          type: 'boolean',
          description: 'If true, remove existing indicator markers from the active canvas.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'eda_modify_primitives',
    description:
      'Safely modify attributes/coordinates/properties of one or more schematic or PCB primitives by primitiveId (runs natively inside EasyEDA Pro sandbox without needing dynamic eval, and automatically commits changes via prim.done()).',
    inputSchema: {
      type: 'object',
      properties: {
        updates: {
          type: 'array',
          description: 'List of primitive property updates to apply.',
          items: {
            type: 'object',
            properties: {
              primitiveId: { type: 'string' },
              designator: { type: 'string' },
              name: { type: 'string' },
              net: { type: 'string' },
              padNumber: { type: 'string' },
              content: { type: 'string' },
              layer: { type: ['number', 'string'] },
              x: { type: 'number' },
              y: { type: 'number' },
              rotation: { type: 'number' },
              lineWidth: { type: 'number' },
              supplierId: { type: 'string' },
              manufacturerId: { type: 'string' },
              otherProperty: { type: 'object' },
            },
            required: ['primitiveId'],
          },
        },
      },
      required: ['updates'],
      additionalProperties: false,
    },
  },
  {
    name: 'eda_call_api',
    description:
      'Invoke any EasyEDA Pro static API method `eda.<namespace>.<method>(...args)` directly inside the extension sandbox (e.g. namespace="pcb_Drc", method="check", args=[]). Works in all sandbox modes without dynamic eval.',
    inputSchema: {
      type: 'object',
      properties: {
        namespace: {
          type: 'string',
          description: 'Property name on `eda`, e.g. "pcb_Drc", "sch_Drc", "pcb_PrimitivePad", "sch_PrimitiveText".',
        },
        method: {
          type: 'string',
          description: 'Method name on `eda[namespace]`, e.g. "create", "delete", "check".',
        },
        args: {
          type: 'array',
          items: {},
          description: 'Positional arguments array passed to the method.',
        },
      },
      required: ['namespace', 'method'],
      additionalProperties: false,
    },
  },
  {
    name: 'eda_pcb_align_check',
    description:
      'High-level PCB tool (pcb.alignCheck): batch symmetric placement by designators, symmetry axis, and minimum spacing (mil), with spacing and collision preview. Preview mode (default apply=false) never writes; apply=true requires explicit authorized=true.',
    inputSchema: {
      type: 'object',
      properties: {
        designators: {
          type: 'array',
          items: { type: 'string' },
          description: 'At least 2 PCB component designators to align symmetrically.',
        },
        axis: {
          type: 'string',
          enum: ['x', 'y'],
          description: 'Symmetry axis: "x" mirrors across vertical line x=axisValue, "y" across horizontal line y=axisValue.',
        },
        axisValue: {
          type: 'number',
          description: 'Optional symmetry axis coordinate in mil (defaults to average of target components).',
        },
        minGapMil: {
          type: 'number',
          description: 'Minimum bounding-box edge gap in mil (default: 0).',
        },
        pairs: {
          type: 'array',
          items: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 },
          description: 'Optional explicit symmetric pairs of designators.',
        },
        mode: {
          type: 'string',
          enum: ['mirror', 'distribute'],
          description: 'Placement mode (default: "mirror").',
        },
        apply: {
          type: 'boolean',
          description: 'If false (default), preview only without writing. If true, requires authorized=true.',
        },
        authorized: {
          type: 'boolean',
          description: 'Explicit user authorization required to apply writes when apply=true.',
        },
      },
      required: ['designators', 'axis'],
      additionalProperties: false,
    },
  },
  {
    name: 'eda_pcb_route_batch',
    description:
      'High-level PCB tool (pcb.routeBatch): batch route polyline segments by net, layer, lineWidth, and points, then verify unconnected nets (explicitly returning status="unknown" if verification cannot be proven). Preview mode (default apply=false) never writes; apply=true requires explicit authorized=true.',
    inputSchema: {
      type: 'object',
      properties: {
        routes: {
          type: 'array',
          description: 'List of routes to plan/apply.',
          items: {
            type: 'object',
            properties: {
              net: { type: 'string' },
              layer: { type: ['number', 'string'] },
              lineWidth: { type: 'number' },
              points: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    x: { type: 'number' },
                    y: { type: 'number' },
                  },
                  required: ['x', 'y'],
                },
                minItems: 2,
              },
            },
            required: ['net', 'layer', 'lineWidth', 'points'],
          },
        },
        verifyUnconnected: {
          type: 'boolean',
          description: 'Whether to run unconnected-net verification after planning/applying (default: true).',
        },
        apply: {
          type: 'boolean',
          description: 'If false (default), preview only without writing. If true, requires authorized=true.',
        },
        authorized: {
          type: 'boolean',
          description: 'Explicit user authorization required to apply writes when apply=true.',
        },
      },
      required: ['routes'],
      additionalProperties: false,
    },
  },
  {
    name: 'eda_pcb_label_fit',
    description:
      'High-level PCB tool (pcb.labelFit): automatically arrange silkscreen designator labels to avoid pads with collision-free preview. Preview mode (default apply=false) never writes; apply=true requires explicit authorized=true.',
    inputSchema: {
      type: 'object',
      properties: {
        designators: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of component designators to arrange (defaults to all matching labels).',
        },
        clearanceMil: {
          type: 'number',
          description: 'Minimum clearance from pads in mil (default: 8).',
        },
        preferredSides: {
          type: 'array',
          items: { type: 'string', enum: ['top', 'bottom', 'left', 'right'] },
          description: 'Preferred side search order (default: ["top","bottom","right","left"]).',
        },
        stepMil: {
          type: 'number',
          description: 'Radial search step in mil (default: 15).',
        },
        maxAttempts: {
          type: 'number',
          description: 'Maximum candidate positions per label (default: 24).',
        },
        apply: {
          type: 'boolean',
          description: 'If false (default), preview only without writing. If true, requires authorized=true.',
        },
        authorized: {
          type: 'boolean',
          description: 'Explicit user authorization required to apply writes when apply=true.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'eda_pcb_capabilities',
    description:
      'High-level PCB tool (pcb.capabilities): strictly read-only inspection of available EasyEDA Pro PCB API namespaces/methods, verification capabilities, and observed copper pour parameters.',
    inputSchema: {
      type: 'object',
      properties: {
        includeMethods: {
          type: 'boolean',
          description: 'Include callable method names for each probed namespace (default: true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'eda_doc_context',
    description:
      'High-level read-only tool (doc.context): extract only the requested fields from the active EasyEDA Pro document context. Strictly validates field names and omits all unrelated fields. The full eda_get_full_document_context tool remains unchanged.',
    inputSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'string',
            enum: [
              'timestamp',
              'document',
              'componentCount',
              'netCount',
              'components',
              'nets',
              'unconnectedPins',
              'schematic',
              'schematic.wireCount',
              'pcb',
              'pcb.boardBoundsMil',
              'pcb.layersUsed',
              'pcb.trackCount',
              'pcb.viaCount',
              'pcb.pourCount',
              'pcb.padCount',
              'pcb.tracks',
              'pcb.tracksTruncated',
              'pcb.vias',
              'pcb.pours',
            ],
          },
          description: 'Non-empty list of allowed document context fields to return.',
        },
        prioritizeNets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of net names to prioritize when requesting pcb or pcb.tracks.',
        },
      },
      required: ['fields'],
      additionalProperties: false,
    },
  },
  {
    name: 'eda_execute_js',
    description:
      'Execute async JavaScript inside the live EasyEDA Pro extension context with access to the global `eda` object (JLCEDA Pro v4.1+ API). Use `return ...;` to return JSON-serializable results. Note: When mutating a primitive via `prim.setState_*()`, call `await prim.done()` to commit changes to the canvas, or use `eda.sch_PrimitiveComponent.modify(...)` / `eda.pcb_PrimitiveComponent.modify(...)`.',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description:
            'Async JavaScript function body with eda in scope. Collection APIs may return null; guard before mapping. Example: const sel = await eda.pcb_SelectControl.getAllSelectedPrimitives(); return (sel ?? []).map(p => p.getState_PrimitiveId());',
        },
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
];

function write(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function callBridgeRpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(BRIDGE_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params }),
  });
  const data = (await res.json()) as { ok: boolean; result?: unknown; error?: string };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Bridge RPC HTTP ${res.status}`);
  }
  return data.result;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    return;
  }

  if (req.id === undefined) return;
  const id = req.id;

  try {
    if (req.method === 'initialize') {
      const protocolVersion =
        typeof req.params?.protocolVersion === 'string'
          ? req.params.protocolVersion
          : '2024-11-05';
      write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'easyeda-pro-bridge',
            version: '0.2.0',
          },
        },
      });
      return;
    }

    if (req.method === 'ping') {
      write({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (req.method === 'tools/list') {
      write({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '');
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;

      if (!VALID_TOOL_NAMES.has(name)) {
        write({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          },
        });
        return;
      }

      const result = await callBridgeRpc(name, args);
      write({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
            },
          ],
        },
      });
      return;
    }

    write({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (req.method === 'tools/call') {
      write({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error calling EasyEDA Pro: ${message}` }],
        },
      });
    } else {
      write({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message },
      });
    }
  }
});
