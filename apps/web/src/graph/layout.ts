import type { ELK as ElkInstance, ElkNode } from "elkjs";
export interface WorkflowJson { readonly id: string; readonly nodes: readonly { readonly id: string; readonly kind: "deterministic" | "model" | "gate" | "loop" | "human" | "subgraph"; readonly label: string; readonly config?: Readonly<Record<string, unknown>> }[]; readonly edges: readonly { readonly id: string; readonly from: string; readonly to: string }[] }
/** React Flow hides unmeasured nodes. Start with ELK's box until the first resize observation. */
export const INITIAL_NODE_SIZE = { initialWidth: 180, initialHeight: 44 } as const;

export interface LayoutShape {
  readonly id: string;
  readonly nodes: readonly { readonly id: string }[];
  readonly edges: WorkflowJson["edges"];
}
export interface PositionedNode { readonly id: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }
type ElkConstructor = new() => ElkInstance;
// elkjs is 1.6 MB minified and is only reachable once a graph is laid out, so it loads on
// demand rather than from the entry chunk. The promise is cached so repeated layouts share
// one module instance.
let elkModule: Promise<ElkConstructor> | null = null;
function loadElk(): Promise<ElkConstructor> {
  if (elkModule !== null) return elkModule;
  const pending = import("elkjs").then((module) => {
    const candidate: unknown = module.default ?? module;
    if (typeof candidate !== "function") throw new TypeError("ELK_MODULE_CONSTRUCTOR_MISSING");
    return candidate as ElkConstructor;
  });
  elkModule = pending;
  void pending.catch(() => { if (elkModule === pending) elkModule = null; });
  return pending;
}
// Laid out top-down rather than left-to-right. Column two is the fluid column but it is
// still far taller than it is wide, and audit-deep is an eight-layer chain: laid out RIGHT
// it only fits at 0.38 scale, which renders the labels illegible. DOWN fits the same graph
// at 0.72 and reads in the same order as the stage list beneath it.
export async function layoutWorkflow(workflow: LayoutShape): Promise<readonly PositionedNode[]> {
  if (workflow.nodes.length === 0) return Object.freeze([]);
  const ElkConstructor = await loadElk();
  const elk = new ElkConstructor();
  const graph = await elk.layout({ id: workflow.id, layoutOptions: { "elk.algorithm": "layered", "elk.direction": "DOWN", "elk.spacing.nodeNode": "20", "elk.layered.spacing.nodeNodeBetweenLayers": "52" }, children: workflow.nodes.map(({ id }) => ({ id, width: INITIAL_NODE_SIZE.initialWidth, height: INITIAL_NODE_SIZE.initialHeight })), edges: workflow.edges.map(({ id, from, to }) => ({ id, sources: [from], targets: [to] })) });
  return Object.freeze((graph.children ?? []).map(({ id, x, y, width, height }: ElkNode) => Object.freeze({ id, x: x ?? 0, y: y ?? 0, width: width ?? 180, height: height ?? 44 })));
}
