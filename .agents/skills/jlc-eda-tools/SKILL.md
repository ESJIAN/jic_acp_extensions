---
name: jlc-eda-tools
description: High-level EasyEDA Pro (嘉立创EDA 专业版) PCB and document tools for symmetric alignment preview, batch routing with unconnected verification, silkscreen label fitting, read-only capability/pour inspection, and field-filtered document context reading.
---

# JLCEDA Pro High-Level PCB Tools

All write-capable tools default to **read-only preview** (`apply: false`). Writing to the PCB requires **both** `apply: true` and explicit user authorization `authorized: true`.

## Tool Mapping

| Logical Name | MCP / RPC Tool Name | Mode |
| --- | --- | --- |
| `pcb.alignCheck` | `eda_pcb_align_check` | Preview (`apply: false`) / Explicit apply |
| `pcb.routeBatch` | `eda_pcb_route_batch` | Preview (`apply: false`) / Explicit apply |
| `pcb.labelFit` | `eda_pcb_label_fit` | Preview (`apply: false`) / Explicit apply |
| `pcb.capabilities` | `eda_pcb_capabilities` | Strictly read-only |
| `doc.context` | `eda_doc_context` | Strictly read-only (field-filtered) |

## Examples

### 1. `pcb.alignCheck` (`eda_pcb_align_check`)

Preview symmetric placement across `x = 1000 mil` with a minimum gap of `20 mil`:

```json
{
  "tool": "eda_pcb_align_check",
  "arguments": {
    "designators": ["R1", "R2", "C1", "C2"],
    "axis": "x",
    "axisValue": 1000,
    "minGapMil": 20,
    "apply": false
  }
}
```

### 2. `pcb.routeBatch` (`eda_pcb_route_batch`)

Preview multi-segment routing on `GND` and `3V3` and check unconnected nets (returns `unconnectedCheck.status: "unknown"` if the active API cannot verify per-net connectivity):

```json
{
  "tool": "eda_pcb_route_batch",
  "arguments": {
    "routes": [
      {
        "net": "3V3",
        "layer": 1,
        "lineWidth": 10,
        "points": [
          { "x": 100, "y": 100 },
          { "x": 200, "y": 100 },
          { "x": 200, "y": 180 }
        ]
      }
    ],
    "verifyUnconnected": true,
    "apply": false
  }
}
```

### 3. `pcb.labelFit` (`eda_pcb_label_fit`)

Preview silkscreen designator rearrangement avoiding pads by at least `8 mil`:

```json
{
  "tool": "eda_pcb_label_fit",
  "arguments": {
    "clearanceMil": 8,
    "preferredSides": ["top", "bottom", "right", "left"],
    "apply": false
  }
}
```

### 4. `pcb.capabilities` (`eda_pcb_capabilities`)

Read-only check of available PCB namespaces, verification APIs, and copper pour parameters:

```json
{
  "tool": "eda_pcb_capabilities",
  "arguments": {
    "includeMethods": true
  }
}
```

### 5. `doc.context` (`eda_doc_context`)

Read-only field-level extraction of the active document context (validates field names and omits all unrelated fields; `eda_get_full_document_context` remains unchanged):

```json
{
  "tool": "eda_doc_context",
  "arguments": {
    "fields": ["document", "componentCount", "pcb.trackCount", "pcb.pourCount"]
  }
}
```

Allowed fields: `timestamp`, `document`, `componentCount`, `netCount`, `components`, `nets`, `unconnectedPins`, `schematic`, `schematic.wireCount`, `pcb`, `pcb.boardBoundsMil`, `pcb.layersUsed`, `pcb.trackCount`, `pcb.viaCount`, `pcb.pourCount`, `pcb.padCount`, `pcb.tracks`, `pcb.tracksTruncated`, `pcb.vias`, `pcb.pours`.
