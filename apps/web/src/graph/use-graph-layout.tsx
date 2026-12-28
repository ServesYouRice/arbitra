import { useEffect, useState } from "react";
import { layoutWorkflow, type LayoutShape } from "./layout.js";

/** Only topology affects the fixed-size ELK boxes. Text and selection stay live in the canvas. */
export function useGraphLayout(graph: LayoutShape, editing = false) {
  const shape = JSON.stringify({
    nodes: graph.nodes.map(({ id }) => ({ id })),
    edges: graph.edges.map(({ id, from, to }) => ({ id, from, to })),
  });
  const [positions, setPositions] = useState<ReadonlyMap<string, { x: number; y: number }>>(new Map());
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    const input = JSON.parse(shape) as Omit<LayoutShape, "id">;
    void layoutWorkflow({ id: "workflow-root", ...input }).then((layout) => {
      if (active) setPositions(new Map(layout.map(({ id, x, y }) => [id, { x, y }])));
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [shape, attempt]);
  const warning = !failed ? null : <div className="state" data-state="degraded" role="alert">
    <p>The graph could not be laid out. {editing ? "If retrying fails, save your changes before reloading the page." : "If retrying fails, reload the page."}</p>
    <button className="button" type="button" onClick={() => setAttempt((value) => value + 1)}>Retry layout</button>
  </div>;
  return { positions, warning };
}
