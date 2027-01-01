import type { EdaRpcRequest, EdaRpcResponse } from '@jlc-acp/protocol';
import { collectSelectionContext, getActiveDocumentInfo } from './selection';
import { collectFullDocumentContext } from './full-context';
import { executeDocContext, type DocContextParams } from './doc-context';
import {
  executePcbAlignCheck,
  executePcbCapabilities,
  executePcbLabelFit,
  executePcbRouteBatch,
  type AlignCheckParams,
  type CapabilitiesParams,
  type LabelFitParams,
  type RouteBatchParams,
} from './pcb-tools';

export interface PrimitiveMutationSpec {
  primitiveId: string;
  designator?: string;
  name?: string;
  net?: string;
  padNumber?: string;
  content?: string;
  layer?: number | string;
  x?: number;
  y?: number;
  rotation?: number;
  lineWidth?: number;
  supplierId?: string;
  manufacturerId?: string;
  otherProperty?: Record<string, unknown>;
}

async function applyPrimitiveMutations(
  eda: any,
  updates: PrimitiveMutationSpec[]
): Promise<Array<{ primitiveId: string; updated: boolean; error?: string }>> {
  const doc = await getActiveDocumentInfo(eda);
  const isSch = doc.documentType === 'schematic' || doc.documentType === 'symbol';
  const selectCtrl = isSch ? eda?.sch_SelectControl : eda?.pcb_SelectControl;

  // Save current selection so we can resolve any primitive object by ID cleanly
  const origIds: string[] =
    (await selectCtrl?.getAllSelectedPrimitives_PrimitiveId?.().catch(() => [])) || [];

  const results: Array<{ primitiveId: string; updated: boolean; error?: string }> = [];

  try {
    for (const u of updates) {
      try {
        if (isSch) eda.sch_SelectControl?.clearSelected?.();
        else await eda.pcb_SelectControl?.clearSelected?.();

        const okSel = await selectCtrl?.doSelectPrimitives?.([u.primitiveId]);
        const list: any[] = (await selectCtrl?.getAllSelectedPrimitives?.()) || [];
        const target = list.find(
          (p) => String(p?.getState_PrimitiveId?.() ?? '') === u.primitiveId
        ) || (okSel ? list[0] : undefined);

        if (!target) {
          results.push({
            primitiveId: u.primitiveId,
            updated: false,
            error: `Primitive ${u.primitiveId} not found on active ${doc.documentType} canvas`,
          });
          continue;
        }

        if (u.designator !== undefined && typeof target.setState_Designator === 'function') {
          target.setState_Designator(u.designator);
        }
        if (u.name !== undefined && typeof target.setState_Name === 'function') {
          target.setState_Name(u.name);
        }
        if (u.net !== undefined && typeof target.setState_Net === 'function') {
          target.setState_Net(u.net);
        }
        if (u.padNumber !== undefined && typeof target.setState_PadNumber === 'function') {
          target.setState_PadNumber(u.padNumber);
        }
        if (u.content !== undefined && typeof target.setState_Content === 'function') {
          target.setState_Content(u.content);
        }
        if (u.layer !== undefined && typeof target.setState_Layer === 'function') {
          target.setState_Layer(u.layer);
        }
        if (u.x !== undefined && typeof target.setState_X === 'function') {
          target.setState_X(u.x);
        }
        if (u.y !== undefined && typeof target.setState_Y === 'function') {
          target.setState_Y(u.y);
        }
        if (u.rotation !== undefined && typeof target.setState_Rotation === 'function') {
          target.setState_Rotation(u.rotation);
        }
        if (u.lineWidth !== undefined && typeof target.setState_LineWidth === 'function') {
          target.setState_LineWidth(u.lineWidth);
        }
        if (u.supplierId !== undefined && typeof target.setState_SupplierId === 'function') {
          target.setState_SupplierId(u.supplierId);
        }
        if (u.manufacturerId !== undefined && typeof target.setState_ManufacturerId === 'function') {
          target.setState_ManufacturerId(u.manufacturerId);
        }
        if (u.otherProperty && typeof target.setState_OtherProperty === 'function') {
          const prev =
            (typeof target.getState_OtherProperty === 'function'
              ? target.getState_OtherProperty()
              : {}) || {};
          target.setState_OtherProperty({ ...prev, ...u.otherProperty });
        }

        if (typeof target.done === 'function') {
          await target.done();
        }
        results.push({ primitiveId: u.primitiveId, updated: true });
      } catch (err) {
        results.push({
          primitiveId: u.primitiveId,
          updated: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    try {
      if (isSch) eda.sch_SelectControl?.clearSelected?.();
      else await eda.pcb_SelectControl?.clearSelected?.();
      if (origIds.length > 0) {
        await selectCtrl?.doSelectPrimitives?.(origIds);
      }
    } catch {
      // ignore restore errors
    }
  }

  return results;
}

export async function executeEdaRpc(
  eda: any,
  req: EdaRpcRequest,
  onAfterMutate?: () => void
): Promise<EdaRpcResponse> {
  try {
    if (req.method === 'eda_get_selection') {
      const ctx = await collectSelectionContext(eda);
      return { type: 'eda:rpc_response', id: req.id, ok: true, result: ctx };
    }

    if (req.method === 'eda_get_full_document_context') {
      const prio = Array.isArray(req.params?.prioritizeNets)
        ? req.params.prioritizeNets.map(String)
        : undefined;
      const fullCtx = await collectFullDocumentContext(eda, prio);
      return { type: 'eda:rpc_response', id: req.id, ok: true, result: fullCtx };
    }

    if (req.method === 'eda_get_active_document') {
      const doc = await getActiveDocumentInfo(eda);
      const isSch = doc.documentType === 'schematic' || doc.documentType === 'symbol';
      const isPcb = doc.documentType === 'pcb' || doc.documentType === 'footprint';
      let mousePosition: unknown = undefined;
      try {
        if (isSch) mousePosition = await eda?.sch_SelectControl?.getCurrentMousePosition?.();
        else if (isPcb) mousePosition = await eda?.pcb_SelectControl?.getCurrentMousePosition?.();
      } catch {
        // ignore
      }
      return {
        type: 'eda:rpc_response',
        id: req.id,
        ok: true,
        result: { ...doc, mousePosition },
      };
    }

    if (req.method === 'eda_select_primitives') {
      const idsRaw = req.params?.primitiveIds;
      const primitiveIds = Array.isArray(idsRaw)
        ? idsRaw.map(String)
        : typeof idsRaw === 'string'
          ? [idsRaw]
          : [];
      const zoom = req.params?.zoom !== false;
      const doc = await getActiveDocumentInfo(eda);
      const isSch = doc.documentType === 'schematic' || doc.documentType === 'symbol';

      let selected = false;
      if (isSch && eda?.sch_SelectControl?.doSelectPrimitives) {
        eda.sch_SelectControl.clearSelected?.();
        selected = Boolean(await eda.sch_SelectControl.doSelectPrimitives(primitiveIds));
      } else if (eda?.pcb_SelectControl?.doSelectPrimitives) {
        await eda.pcb_SelectControl.clearSelected?.();
        selected = Boolean(await eda.pcb_SelectControl.doSelectPrimitives(primitiveIds));
      }

      let zoomed: unknown = false;
      if (zoom && selected && eda?.dmt_EditorControl?.zoomToSelectedPrimitives) {
        zoomed = await eda.dmt_EditorControl.zoomToSelectedPrimitives(doc.tabId);
      }

      onAfterMutate?.();
      return {
        type: 'eda:rpc_response',
        id: req.id,
        ok: true,
        result: { selected, primitiveIds, zoomed: Boolean(zoomed) },
      };
    }

    if (req.method === 'eda_highlight_primitives') {
      const doc = await getActiveDocumentInfo(eda);
      if (req.params?.clear) {
        const cleared = await eda?.dmt_EditorControl?.removeIndicatorMarkers?.(doc.tabId);
        return {
          type: 'eda:rpc_response',
          id: req.id,
          ok: true,
          result: { cleared: Boolean(cleared), tabId: doc.tabId },
        };
      }

      const markers = Array.isArray(req.params?.markers) ? req.params.markers : [];
      const zoom = Boolean(req.params?.zoom);
      await eda?.dmt_EditorControl?.removeIndicatorMarkers?.(doc.tabId).catch(() => false);
      const generated = await eda.dmt_EditorControl.generateIndicatorMarkers(
        markers,
        { r: 255, g: 68, b: 68, alpha: 1 },
        3,
        zoom,
        doc.tabId
      );
      return {
        type: 'eda:rpc_response',
        id: req.id,
        ok: true,
        result: { generated: Boolean(generated), count: markers.length, tabId: doc.tabId },
      };
    }

    if (req.method === 'eda_modify_primitives') {
      const updates = Array.isArray(req.params?.updates)
        ? (req.params.updates as PrimitiveMutationSpec[])
        : [];
      const results = await applyPrimitiveMutations(eda, updates);
      onAfterMutate?.();
      return {
        type: 'eda:rpc_response',
        id: req.id,
        ok: true,
        result: { results },
      };
    }

    if (req.method === 'eda_call_api') {
      const namespace = String(req.params?.namespace ?? '').trim();
      const method = String(req.params?.method ?? '').trim();
      const args = Array.isArray(req.params?.args) ? req.params.args : [];
      if (!namespace || !method) {
        return {
          type: 'eda:rpc_response',
          id: req.id,
          ok: false,
          error: 'Both `namespace` (e.g. "pcb_Drc") and `method` (e.g. "check") are required.',
        };
      }
      const nsObj = eda?.[namespace];
      const fn = nsObj?.[method];
      if (typeof fn !== 'function') {
        return {
          type: 'eda:rpc_response',
          id: req.id,
          ok: false,
          error: `Method eda.${namespace}.${method} is not a function.`,
        };
      }
      const rawResult = await fn.apply(nsObj, args);
      // If result is a primitive instance with getState_PrimitiveId, serialize basic state
      let serialized: unknown = rawResult === undefined ? null : rawResult;
      if (rawResult && typeof rawResult === 'object' && typeof rawResult.getState_PrimitiveId === 'function') {
        serialized = {
          primitiveId: rawResult.getState_PrimitiveId(),
          primitiveType: rawResult.getState_PrimitiveType?.(),
        };
      }
      onAfterMutate?.();
      return {
        type: 'eda:rpc_response',
        id: req.id,
        ok: true,
        result: serialized,
      };
    }

    if (req.method === 'eda_pcb_align_check') {
      const outcome = await executePcbAlignCheck(
        eda,
        (req.params ?? {}) as unknown as AlignCheckParams
      );
      if (!outcome.ok) {
        return { type: 'eda:rpc_response', id: req.id, ok: false, error: outcome.error };
      }
      if (outcome.mutated) onAfterMutate?.();
      return { type: 'eda:rpc_response', id: req.id, ok: true, result: outcome.result };
    }

    if (req.method === 'eda_pcb_route_batch') {
      const outcome = await executePcbRouteBatch(
        eda,
        (req.params ?? {}) as unknown as RouteBatchParams
      );
      if (!outcome.ok) {
        return { type: 'eda:rpc_response', id: req.id, ok: false, error: outcome.error };
      }
      if (outcome.mutated) onAfterMutate?.();
      return { type: 'eda:rpc_response', id: req.id, ok: true, result: outcome.result };
    }

    if (req.method === 'eda_pcb_label_fit') {
      const outcome = await executePcbLabelFit(
        eda,
        (req.params ?? {}) as unknown as LabelFitParams
      );
      if (!outcome.ok) {
        return { type: 'eda:rpc_response', id: req.id, ok: false, error: outcome.error };
      }
      if (outcome.mutated) onAfterMutate?.();
      return { type: 'eda:rpc_response', id: req.id, ok: true, result: outcome.result };
    }

    if (req.method === 'eda_doc_context') {
      const outcome = await executeDocContext(
        eda,
        (req.params ?? {}) as unknown as DocContextParams
      );
      if (!outcome.ok) {
        return { type: 'eda:rpc_response', id: req.id, ok: false, error: outcome.error };
      }
      return { type: 'eda:rpc_response', id: req.id, ok: true, result: outcome.result };
    }

    if (req.method === 'eda_pcb_capabilities') {
      const outcome = await executePcbCapabilities(
        eda,
        (req.params ?? {}) as unknown as CapabilitiesParams
      );
      return { type: 'eda:rpc_response', id: req.id, ok: true, result: outcome.result };
    }

    if (req.method === 'eda_execute_js') {
      const code = String(req.params?.code ?? '');
      if (!code.trim()) {
        return {
          type: 'eda:rpc_response',
          id: req.id,
          ok: false,
          error: 'Parameter `code` is empty.',
        };
      }
      const fn = new Function('eda', `return (async () => {\n${code}\n})();`);
      const result = await fn(eda);
      onAfterMutate?.();
      return {
        type: 'eda:rpc_response',
        id: req.id,
        ok: true,
        result: result === undefined ? null : result,
      };
    }

    return {
      type: 'eda:rpc_response',
      id: req.id,
      ok: false,
      error: `Unsupported RPC method: ${req.method}`,
    };
  } catch (err) {
    return {
      type: 'eda:rpc_response',
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
