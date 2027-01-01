import { getActiveDocumentInfo } from './selection';
import { collectFullDocumentContext } from './full-context';

export const ALLOWED_DOC_CONTEXT_FIELDS = [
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
] as const;

export type DocContextField = (typeof ALLOWED_DOC_CONTEXT_FIELDS)[number];

const ALLOWED_SET = new Set<string>(ALLOWED_DOC_CONTEXT_FIELDS);

export interface DocContextParams {
  fields: string[];
  prioritizeNets?: string[];
}

/**
 * High-level tool: doc.context (`eda_doc_context`)
 * Read-only field-level extraction of the active document context.
 * Strictly validates requested fields and omits unrelated content.
 */
export async function executeDocContext(eda: any, params: DocContextParams) {
  const rawFields = params?.fields;
  if (!Array.isArray(rawFields) || rawFields.length === 0) {
    return {
      ok: false as const,
      error: `Parameter \`fields\` must be a non-empty array. Allowed fields: ${ALLOWED_DOC_CONTEXT_FIELDS.join(', ')}`,
    };
  }

  const normalized: string[] = [];
  const invalid: string[] = [];
  for (const f of rawFields) {
    if (typeof f !== 'string' || !f.trim()) {
      invalid.push(String(f));
      continue;
    }
    const key = f.trim();
    if (!ALLOWED_SET.has(key)) {
      invalid.push(key);
      continue;
    }
    if (!normalized.includes(key)) {
      normalized.push(key);
    }
  }

  if (invalid.length > 0) {
    return {
      ok: false as const,
      error: `Unknown or invalid field(s): ${invalid.join(', ')}. Allowed fields: ${ALLOWED_DOC_CONTEXT_FIELDS.join(', ')}`,
    };
  }

  // Fast path when caller only asks for document metadata
  if (normalized.length === 1 && normalized[0] === 'document') {
    const document = await getActiveDocumentInfo(eda);
    return { ok: true as const, result: { document } };
  }

  const prio = Array.isArray(params?.prioritizeNets)
    ? params.prioritizeNets.map(String)
    : undefined;
  const full = await collectFullDocumentContext(eda, prio);
  const fullRec = full as unknown as Record<string, unknown>;

  const out: Record<string, unknown> = {};
  for (const field of normalized) {
    if (field.includes('.')) {
      const [parent, child] = field.split('.');
      const parentVal = fullRec[parent];
      if (parentVal && typeof parentVal === 'object') {
        const prev =
          out[parent] && typeof out[parent] === 'object'
            ? (out[parent] as Record<string, unknown>)
            : {};
        prev[child] = (parentVal as Record<string, unknown>)[child];
        out[parent] = prev;
      }
    } else if (Object.prototype.hasOwnProperty.call(fullRec, field)) {
      out[field] = fullRec[field];
    }
  }

  return { ok: true as const, result: out };
}
